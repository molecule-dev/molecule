#if canImport(SwiftUI)
  import MoleculeCore
  import SwiftUI

  public struct MoleculeButton: View {
    public enum Tone: String { case primary, secondary, success, error, warning, info }
    public enum Variant { case solid, outline, ghost, link }
    @Environment(\.moleculeTheme) private var theme
    let label: String
    let id: String
    let tone: Tone
    let variant: Variant
    let busy: Bool
    let action: () -> Void

    public init(
      _ label: String, id: String, tone: Tone = .primary, variant: Variant = .solid,
      busy: Bool = false, action: @escaping () -> Void
    ) {
      self.label = label
      self.id = id
      self.tone = tone
      self.variant = variant
      self.busy = busy
      self.action = action
    }

    public var body: some View {
      Button(action: action) {
        HStack(spacing: theme.spacing) {
          if busy { ProgressView().accessibilityHidden(true) }
          Text(label).underline(variant == .link)
        }
      }
      .buttonStyle(ThemedButtonStyle(theme: theme, tone: tone.rawValue, variant: variant))
      .disabled(busy)
      .accessibilityLabel(Text(label))
      .accessibilityValue(Text(busy ? t("ui.spinner.loading", defaultValue: "Loading") : ""))
      .accessibilityIdentifier(molId("button", id))
    }
  }

  private struct ThemedButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    let theme: MoleculeTheme
    let tone: String
    let variant: MoleculeButton.Variant

    func makeBody(configuration: Configuration) -> some View {
      let fill =
        !enabled ? "backgroundTertiary" : configuration.isPressed ? "surfaceSecondary" : tone
      let solid = variant == .solid || configuration.isPressed || !enabled
      let text = theme.foregroundToken(
        on: solid ? fill : "surface", preferred: solid ? "textInverse" : tone)
      let shape = RoundedRectangle(cornerRadius: theme.buttonRadius)
      configuration.label
        .font(theme.buttonFont)
        .padding(.horizontal, theme.buttonPadding)
        .frame(minHeight: theme.touchMinimum)
        .foregroundStyle(theme.color(text))
        .background { if solid { shape.fill(theme.color(fill)) } }
        .overlay {
          if variant == .outline { shape.stroke(theme.color(tone), lineWidth: theme.borderWidth) }
        }
        .contentShape(shape)
    }
  }

  public struct MoleculeInput: View {
    public enum Kind { case text, email, password, newPassword, code }
    @Environment(\.moleculeTheme) private var theme
    @Binding private var text: String
    @FocusState private var focused: Bool
    let label: String
    let id: String
    let kind: Kind
    let error: String?
    let hint: String?

    public init(
      _ label: String, id: String, text: Binding<String>, kind: Kind = .text, error: String? = nil,
      hint: String? = nil
    ) {
      self.label = label
      self.id = id
      _text = text
      self.kind = kind
      self.error = error
      self.hint = hint
    }

    @ViewBuilder private var field: some View {
      switch kind {
      case .password: SecureField(label, text: $text).textContentType(.password)
      case .newPassword: SecureField(label, text: $text).textContentType(.newPassword)
      case .email:
        TextField(label, text: $text)
          .textContentType(.emailAddress)
          .autocorrectionDisabled()
          #if os(iOS)
            .textInputAutocapitalization(.never)
            .keyboardType(.emailAddress)
          #endif
      case .code:
        TextField(label, text: $text)
          .textContentType(.oneTimeCode)
          .autocorrectionDisabled()
          #if os(iOS)
            .textInputAutocapitalization(.never)
          #endif
      case .text: TextField(label, text: $text)
      }
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(label).font(theme.captionFont).accessibilityHidden(true)
        field
          .focused($focused)
          .textFieldStyle(.plain)
          .padding(theme.spacing)
          .frame(minHeight: theme.touchMinimum)
          .background(
            theme.color("inputBackground"), in: RoundedRectangle(cornerRadius: theme.radius)
          )
          .overlay {
            RoundedRectangle(cornerRadius: theme.radius)
              .stroke(
                theme.color(error != nil ? "error" : focused ? "borderFocus" : "border"),
                lineWidth: theme.borderWidth)
          }
          .accessibilityLabel(Text(label))
          .accessibilityHint(Text(error ?? hint ?? ""))
          .accessibilityIdentifier(molId("input", id))
        if let error {
          MoleculeFeedback(error, isError: true)
        } else if let hint {
          Text(hint).font(theme.captionFont)
        }
      }
      .font(theme.bodyFont)
      .foregroundStyle(theme.color("text"))
    }
  }

  public struct MoleculeFeedback: View {
    @Environment(\.moleculeTheme) private var theme
    @AccessibilityFocusState private var focused: Bool
    let message: String
    let isError: Bool

    public init(_ message: String, isError: Bool) {
      self.message = message
      self.isError = isError
    }

    public var body: some View {
      let background = isError ? "errorLight" : "successLight"
      Label(message, systemImage: isError ? "exclamationmark.triangle" : "checkmark.circle")
        .font(theme.captionFont)
        .foregroundStyle(theme.color(theme.foregroundToken(on: background)))
        .padding(theme.spacing)
        .background(theme.color(background), in: RoundedRectangle(cornerRadius: theme.radius))
        .accessibilityFocused($focused)
        .onAppear { focused = true }
    }
  }

  public struct MoleculeCard<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let title: String?
    let content: Content

    public init(_ title: String? = nil, @ViewBuilder content: () -> Content) {
      self.title = title
      self.content = content()
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let title { Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader) }
        content
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(theme.spacing)
      .foregroundStyle(theme.color("text"))
      .background(theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
      .overlay {
        RoundedRectangle(cornerRadius: theme.radius).stroke(
          theme.color("border"), lineWidth: theme.borderWidth)
      }
      .accessibilityElement(children: .contain)
    }
  }

  public struct MoleculeSelect<Value: Hashable>: View {
    let label: String
    let id: String
    let options: [Value]
    let title: (Value) -> String
    @Binding private var selection: Value
    @Environment(\.moleculeTheme) private var theme

    public init(
      _ label: String, id: String, options: [Value], selection: Binding<Value>,
      title: @escaping (Value) -> String
    ) {
      self.label = label
      self.id = id
      self.options = options
      self.title = title
      _selection = selection
    }

    public var body: some View {
      Picker(label, selection: $selection) {
        ForEach(options, id: \.self) { option in Text(title(option)).tag(option) }
      }
      .tint(theme.color("primary"))
      .disabled(options.isEmpty)
      .accessibilityIdentifier(molId("select", id))
    }
  }

  public struct MoleculeTabs<Value: Hashable, Content: View>: View {
    let id: String
    let options: [Value]
    let title: (Value) -> String
    let content: (Value) -> Content
    @Binding private var selection: Value
    @Environment(\.moleculeTheme) private var theme

    public init(
      id: String, options: [Value], selection: Binding<Value>, title: @escaping (Value) -> String,
      @ViewBuilder content: @escaping (Value) -> Content
    ) {
      self.id = id
      self.options = options
      self.title = title
      self.content = content
      _selection = selection
    }

    public var body: some View {
      TabView(selection: $selection) {
        ForEach(options, id: \.self) { option in
          content(option).tabItem { Text(title(option)) }.tag(option)
        }
      }
      .tint(theme.color("primary"))
      .accessibilityIdentifier(molId("tabs", id))
    }
  }

  public struct MoleculeTable<Row: Identifiable>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var order = TableOrdering()
    let rows: [Row]
    let columns: [MoleculeColumn<Row>]
    let id: String

    public init(id: String, rows: [Row], columns: [MoleculeColumn<Row>]) {
      self.id = id
      self.rows = rows
      self.columns = columns
    }

    public var body: some View {
      if rows.isEmpty || columns.isEmpty {
        Text(t("ui.table.empty", defaultValue: "No data available"))
      } else {
        ScrollView([.horizontal, .vertical]) {
          Grid(
            alignment: .leading, horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing
          ) {
            GridRow {
              ForEach(columns.indices, id: \.self) { index in
                let direction =
                  order.ascending
                  ? t("ui.icon.sortAsc", defaultValue: "↑")
                  : t("ui.icon.sortDesc", defaultValue: "↓")
                let suffix = order.column == index ? " " + direction : ""
                MoleculeButton(
                  columns[index].title + suffix, id: molId(id, "sort", String(index)),
                  variant: .outline
                ) {
                  order.toggle(index)
                }.accessibilityAddTraits(.isHeader)
              }
            }
            ForEach(order.rows(rows, columns: columns)) { row in
              GridRow {
                ForEach(columns.indices, id: \.self) { index in
                  Text(columns[index].value(row)).accessibilityLabel(Text(columns[index].title))
                    .accessibilityValue(Text(columns[index].value(row)))
                }
              }
            }
          }
          .padding(theme.spacing)
        }
        .accessibilityIdentifier(molId("table", id))
      }
    }
  }
#endif
