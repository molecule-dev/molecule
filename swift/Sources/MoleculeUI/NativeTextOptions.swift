import Foundation

public struct NativeTextOptions: Sendable {
  public enum Kind: String, Sendable, CaseIterable {
    case text, email, password, newPassword, code, number, tel, url, search, date, time
    case dateTimeLocal = "datetime-local"
  }
  public enum Mode: Sendable { case text, decimal, numeric, tel, search, email, url }
  public struct Rows: Sendable, Equatable {
    public let minimum: Int
    public let maximum: Int?
    public init(minimum: Int, maximum: Int? = nil) {
      let lower = max(1, minimum)
      self.minimum = lower
      self.maximum = maximum.map { max(lower, $0) }
    }
    public func visible(_ measured: Int) -> Int { min(maximum ?? Int.max, max(minimum, measured)) }
  }
  public var mode: Mode?
  public var readOnly, required, selectTextOnFocus, autoFocus: Bool
  public var minLength, maxLength: Int?
  public var placeholder: String?
  public var onPasteText: (@MainActor @Sendable (String) -> Void)?
  public init(
    mode: Mode? = nil, readOnly: Bool = false, required: Bool = false, minLength: Int? = nil,
    maxLength: Int? = nil, placeholder: String? = nil, selectTextOnFocus: Bool = false,
    autoFocus: Bool = false, onPasteText: (@MainActor @Sendable (String) -> Void)? = nil
  ) {
    self.mode = mode
    self.readOnly = readOnly
    self.required = required
    self.minLength = minLength
    self.maxLength = maxLength
    self.placeholder = placeholder
    self.selectTextOnFocus = selectTextOnFocus
    self.autoFocus = autoFocus
    self.onPasteText = onPasteText
  }
  public func keyboard(_ kind: Kind) -> Mode {
    if let mode { return mode }
    switch kind {
    case .email: return .email
    case .number: return .decimal
    case .url: return .url
    case .search: return .search
    case .tel: return .tel
    default: return .text
    }
  }
  public func acceptsLength(_ value: String) -> Bool {
    if readOnly { return true }
    if value.isEmpty { return !required }
    return value.utf16.count >= (minLength ?? 0) && value.utf16.count <= (maxLength ?? Int.max)
  }
  public func valid(_ value: String, bounds: RendererFieldBounds) -> Bool {
    readOnly || (acceptsLength(value) && (value.isEmpty || bounds.valid(value)))
  }
  public func edit(_ value: String, previous: String, multiline: Bool = false) -> String {
    guard !readOnly else { return previous }
    let next =
      multiline
      ? value
      : value.replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
    guard let maxLength, maxLength >= 0, next.utf16.count > maxLength else { return next }
    var length = 0
    return String(
      next.prefix { character in
        length += character.utf16.count
        return length <= maxLength
      })
  }
  public func submission(_ value: String, kind: Kind) -> String {
    let line = value.replacingOccurrences(of: "\r", with: "").replacingOccurrences(
      of: "\n", with: "")
    return kind == .url || kind == .email
      ? line.trimmingCharacters(in: CharacterSet(charactersIn: " \t\u{c}")) : line
  }
  @MainActor @discardableResult public func consumePaste(_ text: String) -> Bool {
    guard !text.isEmpty, !readOnly, let onPasteText else { return false }
    onPasteText(text)
    return true
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeCore
  #if os(iOS)
    import UIKit
    extension NativeTextOptions.Mode {
      fileprivate var keyboardType: UIKeyboardType {
        switch self {
        case .text: .default
        case .email: .emailAddress
        case .tel: .phonePad
        case .search: .webSearch
        case .url: .URL
        case .decimal: .decimalPad
        case .numeric: .numberPad
        }
      }
    }
  #endif

  @available(iOS 18, macOS 15, *)
  private struct SelectingEntry: View {
    let label: String
    @Binding var text: String
    let axis: Axis
    @State private var selection: TextSelection?
    @FocusState private var focused: Bool
    var body: some View {
      TextField(label, text: $text, selection: $selection, axis: axis)
        .focused($focused)
        .onChange(of: focused, initial: true) { _, value in
          if value { selection = TextSelection(range: text.startIndex..<text.endIndex) }
        }
    }
  }

  struct NativeTextEntry: View {
    let label: String
    @Binding var text: String
    let kind: NativeTextOptions.Kind
    let options: NativeTextOptions
    var rows: NativeTextOptions.Rows?
    private var input: Binding<String> {
      Binding(
        get: { text },
        set: { value in text = options.edit(value, previous: text, multiline: rows != nil) })
    }
    private var placeholder: String { options.placeholder ?? label }
    @ViewBuilder private var editor: some View {
      if options.readOnly {
        if kind == .password || kind == .newPassword {
          SecureField(placeholder, text: input).disabled(true)
        } else {
          Text(verbatim: text).textSelection(.enabled).frame(
            maxWidth: .infinity, alignment: .leading)
        }
      } else {
        switch kind {
        case .password: SecureField(placeholder, text: input).textContentType(.password)
        case .newPassword: SecureField(placeholder, text: input).textContentType(.newPassword)
        case .email: plain.textContentType(.emailAddress).autocorrectionDisabled()
        case .code: plain.textContentType(.oneTimeCode).autocorrectionDisabled()
        case .url: plain.autocorrectionDisabled()
        case .search: plain.submitLabel(.search)
        default: plain
        }
      }
    }
    @ViewBuilder private var plain: some View {
      let axis: Axis = rows == nil ? .horizontal : .vertical
      if #available(iOS 18, macOS 15, *), options.selectTextOnFocus {
        SelectingEntry(label: placeholder, text: input, axis: axis)
      } else {
        TextField(placeholder, text: input, axis: axis)
      }
    }
    @ViewBuilder private var lines: some View {
      if let rows {
        if let maximum = rows.maximum {
          editor.lineLimit(rows.minimum...maximum)
        } else {
          editor.lineLimit(rows.minimum...)
        }
      } else {
        editor
      }
    }
    public var body: some View {
      HStack {
        lines
          #if os(iOS)
            .keyboardType(options.keyboard(kind).keyboardType)
            .textInputAutocapitalization(kind == .text || kind == .search ? .sentences : .never)
          #endif
        if options.onPasteText != nil, !options.readOnly {
          PasteButton(payloadType: String.self) { strings in
            if let value = strings.first { Task { @MainActor in options.consumePaste(value) } }
          }
        }
      }
    }
  }

  public struct MoleculeTextarea: View {
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    @Binding private var value: String
    private let label: String
    private let rows: NativeTextOptions.Rows
    private let options: NativeTextOptions
    private let error: String?
    public init(
      _ label: String, text: Binding<String>, rows: Int = 3, error: String? = nil,
      autoGrow: NativeTextOptions.Rows? = nil, options: NativeTextOptions = .init()
    ) {
      self.label = label
      _value = text
      self.rows = autoGrow ?? .init(minimum: rows, maximum: rows)
      self.error = error
      self.options = options
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(label).font(theme.headingFont)
        NativeTextEntry(label: label, text: $value, kind: .text, options: options, rows: rows)
          .focused($focused)
          .font(theme.bodyFont).textFieldStyle(.plain)
          .padding(theme.spacing)
          .background(
            theme.color("inputBackground"), in: RoundedRectangle(cornerRadius: theme.radius)
          )
          .overlay {
            RoundedRectangle(cornerRadius: theme.radius).strokeBorder(
              theme.color(error == nil ? "border" : "error")
            ).allowsHitTesting(false)
          }
          .accessibilityLabel(label)
          .onAppear { if options.autoFocus && !options.readOnly { focused = true } }
        if let error { Text(error).foregroundStyle(theme.color("error")) }
      }
    }
  }
#endif
