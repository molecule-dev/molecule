import Foundation
import MoleculeCore

public struct LinkDestination: Equatable, Sendable {
  public let target: String
  public init(to path: String, currentPath: String) {
    if path == currentPath || path == currentPath + "/" {
      target = (path.hasSuffix("/") ? String(path.dropLast()) : path) + "#top"
    } else {
      target = path
    }
  }
}

public struct CopyFeedback: Sendable {
  public let duration: Duration
  public private(set) var deadline: Duration?
  public init(duration: Duration = .milliseconds(1500)) { self.duration = max(.zero, duration) }
  @MainActor public mutating func copy(
    _ value: String, to clipboard: any DeviceClipboard, now: Duration
  ) throws {
    deadline = nil
    try clipboard.write(text: value, html: nil)
    deadline = now + duration
  }
  public func copied(at instant: Duration) -> Bool { deadline.map { instant < $0 } ?? false }
}

public struct SharedLink: Sendable {
  public var url: String
  public var showsQR: Bool
  public var protected: Bool?
  public var passwordLabel: String?
  public init(
    _ url: String, showsQR: Bool = false, protected: Bool? = nil, passwordLabel: String? = nil
  ) {
    self.url = url
    self.showsQR = showsQR
    self.protected = protected
    self.passwordLabel = passwordLabel
  }
  public var label: String {
    if let passwordLabel, !passwordLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return passwordLabel
    }
    return t("shareLink.passwordProtect", defaultValue: "Password protect")
  }
  public var qr: QRPayload? { showsQR ? QRPayload(url) : nil }
}

public struct SocialShare: Sendable {
  public enum Platform: String, Sendable, CaseIterable {
    case twitter, x, linkedin, facebook, reddit, email, copy
    public var label: String {
      let fallback: String
      switch self {
      case .twitter: fallback = "Twitter"
      case .x: fallback = "X"
      case .linkedin: fallback = "LinkedIn"
      case .facebook: fallback = "Facebook"
      case .reddit: fallback = "Reddit"
      case .email: fallback = "Email"
      case .copy: fallback = "Copy"
      }
      return t("share." + rawValue, defaultValue: fallback)
    }
  }
  public let url: String
  public let title: String
  public let platforms: [Platform]
  public init(
    _ url: String, title: String = "",
    platforms: [Platform] = [.twitter, .linkedin, .facebook, .copy]
  ) {
    self.url = url
    self.title = title
    var seen = Set<Platform>()
    self.platforms = platforms.filter { seen.insert($0).inserted }
  }

  public func destination(_ platform: Platform) -> URL? {
    let allowed = CharacterSet(
      charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
    guard let link = url.addingPercentEncoding(withAllowedCharacters: allowed),
      let text = title.addingPercentEncoding(withAllowedCharacters: allowed)
    else { return nil }
    switch platform {
    case .twitter, .x:
      return URL(string: "https://twitter.com/intent/tweet?url=\(link)&text=\(text)")
    case .linkedin:
      return URL(string: "https://www.linkedin.com/sharing/share-offsite/?url=\(link)")
    case .facebook: return URL(string: "https://www.facebook.com/sharer/sharer.php?u=\(link)")
    case .reddit: return URL(string: "https://www.reddit.com/submit?url=\(link)&title=\(text)")
    case .email:
      guard title.rangeOfCharacter(from: .newlines) == nil else { return nil }
      return URL(string: "mailto:?subject=\(text)&body=\(link)")
    case .copy: return nil
    }
  }
}

public struct EmbedTemplate: Sendable {
  public enum Language: String, Sendable { case html, react, iframe }
  public let template: String
  public let language: Language
  public var width, height, theme: String
  public init(
    _ template: String, language: Language = .html, width: String = "", height: String = "",
    theme: String = ""
  ) {
    self.template = template
    self.language = language
    self.width = width
    self.height = height
    self.theme = theme
  }
  public mutating func setPixelDimensions(width: Int, height: Int) {
    self.width = "\(width)px"
    self.height = "\(height)px"
  }
  public var rendered: String {
    template.replacing(/\{\{\s*(width|height|theme)\s*\}\}/) { match in
      switch match.1 {
      case "width": width
      case "height": height
      default: theme
      }
    }
  }
}

public struct JoinCodeEntry: Sendable {
  public enum Alphabet: Sendable { case numeric, letters, alphanumeric }
  public let length: Int
  public let alphabet: Alphabet
  public var autoSubmit: Bool
  public private(set) var value: String = ""
  private var lastSubmission: String?
  public init(
    _ value: String = "", length: Int = 6, alphabet: Alphabet = .alphanumeric,
    autoSubmit: Bool = true
  ) {
    self.length = max(1, length)
    self.alphabet = alphabet
    self.autoSubmit = autoSubmit
    replace(value)
  }
  private func normalize(_ input: String) -> String {
    let filtered = input.utf8.lazy.filter { byte in
      ((48...57).contains(byte) && alphabet != .letters)
        || (((65...90).contains(byte) || (97...122).contains(byte)) && alphabet != .numeric)
    }.prefix(length)
    return String(decoding: filtered, as: UTF8.self).uppercased()
  }
  public mutating func replace(_ input: String) {
    value = normalize(input)
    if value.count < length { lastSubmission = nil }
  }
  @discardableResult
  public mutating func edit(slot: Int, input: String, paste: Bool = false) -> Int {
    let index = min(max(0, slot), length - 1)
    let before = String(value.prefix(index))
    let incoming = normalize(input)
    let suffix = paste ? "" : String(value.dropFirst(index + 1))
    replace(before + incoming + suffix)
    return min(before.count + incoming.count, length - 1)
  }
  public mutating func completion() -> String? {
    guard autoSubmit, value.count == length, value != lastSubmission else { return nil }
    lastSubmission = value
    return value
  }
}

public struct QRPayload: Sendable {
  public enum Correction: String, Sendable {
    case low = "L"
    case medium = "M"
    case quartile = "Q"
    case high = "H"
  }
  public let value: String
  public let correction: Correction
  public let margin: Int
  public let label: String
  public init(
    _ value: String, correction: Correction = .medium, margin: Int = 2, label: String? = nil
  ) {
    self.value = value
    self.correction = correction
    self.margin = min(max(0, margin), 177)
    self.label =
      label
      ?? t("qrCode.aria.label", values: ["value": value], defaultValue: "QR code for {{value}}")
  }
  public struct Run: Equatable, Sendable {
    public let x, y, width: Int
  }

  /// Combine contiguous modules for crisp vector rendering, preserving the quiet zone.
  public func runs(side: Int, isDark: (Int, Int) -> Bool) -> [Run] {
    guard side > 0 else { return [] }
    var runs: [Run] = []
    for row in 0..<side {
      var column = 0
      while column < side {
        if !isDark(row, column) {
          column += 1
          continue
        }
        let start = column
        while column < side && isDark(row, column) { column += 1 }
        runs.append(Run(x: start + margin, y: row + margin, width: column - start))
      }
    }
    return runs
  }
}

public struct CookiePreferences: Sendable {
  public struct Category: Identifiable, Sendable {
    public let id, label: String
    public let description: String?
    public let required, defaultEnabled: Bool
    public init(
      id: String, label: String, description: String? = nil, required: Bool = false,
      defaultEnabled: Bool = false
    ) {
      self.id = id
      self.label = label
      self.description = description
      self.required = required
      self.defaultEnabled = defaultEnabled
    }
  }
  public enum Decision: Sendable { case accept, reject, save }
  public let categories: [Category]
  public private(set) var enabled: [String: Bool]
  public var visible: Bool
  public init(_ categories: [Category] = [], visible: Bool = true) {
    var seen = Set<String>()
    self.categories = categories.filter { seen.insert($0.id).inserted }
    enabled = Dictionary(
      uniqueKeysWithValues: self.categories.map { ($0.id, $0.required || $0.defaultEnabled) })
    self.visible = visible
  }
  public mutating func set(_ id: String, enabled value: Bool) {
    guard let item = categories.first(where: { $0.id == id }), !item.required else { return }
    enabled[id] = value
  }
  @discardableResult
  public mutating func commit(_ decision: Decision) -> [String: Bool] {
    if decision != .save {
      for item in categories { enabled[item.id] = item.required || decision == .accept }
    }
    visible = false
    return enabled
  }
}

#if canImport(SwiftUI)
  import CoreImage
  import MoleculeUI
  import SwiftUI

  public struct MoleculeSafeLink<Label: View>: View {
    private let destination: LinkDestination
    private let navigate: (String) -> Void
    private let label: Label
    public init(
      to path: String, currentPath: String, navigate: @escaping (String) -> Void,
      @ViewBuilder label: () -> Label
    ) {
      destination = LinkDestination(to: path, currentPath: currentPath)
      self.navigate = navigate
      self.label = label()
    }
    public var body: some View {
      Button(action: { navigate(destination.target) }) { label }
        .accessibilityAddTraits(.isLink)
    }
  }

  private struct CopyAction: View {
    let value: String
    let clipboard: any DeviceClipboard
    let duration: Duration
    let onCopy: (String) -> Void
    @State private var feedback = CopyFeedback()
    @State private var origin = ContinuousClock.now
    @State private var message: String?
    @State private var attempt = 0
    var body: some View {
      Button(message ?? t("copyLink.copy", defaultValue: "Copy")) {
        feedback = CopyFeedback(duration: duration)
        attempt &+= 1
        do {
          try feedback.copy(value, to: clipboard, now: origin.duration(to: .now))
          message = t("copyLink.copied", defaultValue: "Copied!")
          onCopy(value)
        } catch {
          message = t("copyLink.failed", defaultValue: "Could not copy")
        }
      }
      .onChange(of: value) { message = nil }
      .task(id: attempt) {
        guard message != nil else { return }
        do {
          try await Task.sleep(for: duration)
          message = nil
        } catch { return }
      }
    }
  }

  public struct MoleculeCopyLinkField: View {
    @Environment(\.moleculeTheme) private var theme
    private let value: String
    private let label: String?
    private let clipboard: any DeviceClipboard
    private let duration: Duration
    private let onCopy: (String) -> Void
    public init(
      _ value: String, label: String? = nil, clipboard: any DeviceClipboard = AppleClipboard(),
      duration: Duration = .milliseconds(1500), onCopy: @escaping (String) -> Void = { _ in }
    ) {
      self.value = value
      self.label = label
      self.clipboard = clipboard
      self.duration = duration
      self.onCopy = onCopy
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let label { Text(label).font(theme.captionFont) }
        HStack(spacing: theme.spacing) {
          Text(verbatim: value).textSelection(.enabled).font(theme.codeFont)
            .accessibilityLabel(label ?? t("copyLink.field", defaultValue: "Link"))
            .accessibilityValue(value)
          CopyAction(value: value, clipboard: clipboard, duration: duration, onCopy: onCopy)
        }
      }
    }
  }

  public struct MoleculeSocialShareButtons: View {
    @Environment(\.moleculeTheme) private var theme
    private let share: SocialShare
    private let clipboard: any DeviceClipboard
    public init(_ share: SocialShare, clipboard: any DeviceClipboard = AppleClipboard()) {
      self.share = share
      self.clipboard = clipboard
    }
    public var body: some View {
      ScrollView(.horizontal) {
        HStack(spacing: theme.spacing) {
          ForEach(share.platforms, id: \.self) { platform in
            if platform == .copy {
              CopyAction(
                value: share.url, clipboard: clipboard, duration: .milliseconds(1500),
                onCopy: { _ in })
            } else if let url = share.destination(platform) {
              Link(platform.label, destination: url)
            }
          }
        }
      }
    }
  }

  public struct MoleculeEmbedSnippet: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var snippet: EmbedTemplate
    private let heading, eyebrow: String?
    private let editWidth, editHeight: Bool
    private let themes: [String: String]
    private let clipboard: any DeviceClipboard
    private let duration: Duration
    private let onCopy: (String) -> Void
    public init(
      _ snippet: Binding<EmbedTemplate>, heading: String? = nil, eyebrow: String? = nil,
      editWidth: Bool = false, editHeight: Bool = false, themes: [String: String] = [:],
      clipboard: any DeviceClipboard = AppleClipboard(), duration: Duration = .milliseconds(1500),
      onCopy: @escaping (String) -> Void = { _ in }
    ) {
      self._snippet = snippet
      self.heading = heading
      self.eyebrow = eyebrow
      self.editWidth = editWidth
      self.editHeight = editHeight
      self.themes = themes
      self.clipboard = clipboard
      self.duration = duration
      self.onCopy = onCopy
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(eyebrow ?? t("embedSnippet.eyebrow", defaultValue: "Copy embed code")).font(
          theme.captionFont)
        Text(heading ?? t("embedSnippet.heading", defaultValue: "Embed code")).font(
          theme.headingFont)
        if editWidth {
          TextField(t("embedSnippet.width", defaultValue: "Width"), text: $snippet.width)
        }
        if editHeight {
          TextField(t("embedSnippet.height", defaultValue: "Height"), text: $snippet.height)
        }
        if !themes.isEmpty {
          Picker(t("embedSnippet.theme", defaultValue: "Theme"), selection: $snippet.theme) {
            ForEach(themes.keys.sorted(), id: \.self) { id in Text(themes[id] ?? id).tag(id) }
          }
        }
        MoleculeCopyLinkField(
          snippet.rendered, clipboard: clipboard, duration: duration, onCopy: onCopy)
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(
        t(
          "embedSnippet.aria.region", values: ["language": snippet.language.rawValue],
          defaultValue: "Embed code ({{language}})"))
    }
  }

  /// One native field accepts selection, paste, deletion, hardware keyboards and one-time code autofill.
  public struct MoleculeJoinCode: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var entry: JoinCodeEntry
    private let disabled: Bool
    private let onComplete: (String) -> Void
    public init(
      _ entry: Binding<JoinCodeEntry>, disabled: Bool = false,
      onComplete: @escaping (String) -> Void
    ) {
      _entry = entry
      self.disabled = disabled
      self.onComplete = onComplete
    }
    private func complete() {
      if !disabled, let value = entry.completion() { onComplete(value) }
    }
    public var body: some View {
      TextField(
        t("joinCode.label", defaultValue: "Join code"),
        text: Binding(
          get: { entry.value }, set: { entry.replace($0) })
      )
      .textContentType(.oneTimeCode)
      .autocorrectionDisabled()
      .font(theme.codeFont)
      .tracking(theme.spacing)
      #if os(iOS)
        .keyboardType(entry.alphabet == .numeric ? .numberPad : .asciiCapable)
        .textInputAutocapitalization(.characters)
      #endif
      .disabled(disabled)
      .onChange(of: entry.value, initial: true) { complete() }
      .onChange(of: entry.autoSubmit) { complete() }
      .onChange(of: disabled) { complete() }
    }
  }

  public struct MoleculeCookieBanner: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var preferences: CookiePreferences
    @State private var details = false
    private let title, description: String?
    private let policy: URL?
    private let onDecision: (CookiePreferences.Decision, [String: Bool]) -> Void
    private let onDismiss: () -> Void
    public init(
      _ preferences: Binding<CookiePreferences>, title: String? = nil, description: String? = nil,
      policy: URL? = nil,
      onDecision: @escaping (CookiePreferences.Decision, [String: Bool]) -> Void,
      onDismiss: @escaping () -> Void = {}
    ) {
      _preferences = preferences
      self.title = title
      self.description = description
      self.policy = policy
      self.onDecision = onDecision
      self.onDismiss = onDismiss
    }
    private func choose(_ decision: CookiePreferences.Decision) {
      let choice = preferences.commit(decision)
      details = false
      onDecision(decision, choice)
      onDismiss()
    }
    public var body: some View {
      if preferences.visible {
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(title ?? t("cookieBanner.title", defaultValue: "Cookie preferences")).font(
            theme.headingFont)
          Text(
            description
              ?? t("cookieBanner.description", defaultValue: "Choose which cookies to allow."))
          if let policy {
            Link(t("cookieBanner.learnMore", defaultValue: "Learn more"), destination: policy)
          }
          if !preferences.categories.isEmpty {
            Button(
              details
                ? t("cookieBanner.hideDetails", defaultValue: "Hide details")
                : t("cookieBanner.customize", defaultValue: "Customize")
            ) { details.toggle() }
            if details {
              ForEach(preferences.categories) { category in
                Toggle(
                  isOn: Binding(
                    get: { preferences.enabled[category.id] ?? false },
                    set: { preferences.set(category.id, enabled: $0) })
                ) {
                  Text(category.label)
                  if let description = category.description { Text(description) }
                }
                .disabled(category.required)
              }
              Button(t("cookieBanner.save", defaultValue: "Save preferences")) { choose(.save) }
            }
          }
          HStack(spacing: theme.spacing) {
            Button(t("cookieBanner.reject", defaultValue: "Reject all")) { choose(.reject) }
            Button(t("cookieBanner.accept", defaultValue: "Accept all")) { choose(.accept) }
          }
        }
        .padding(theme.spacing)
        .background(theme.color("surface"))
      }
    }
  }

  extension QRPayload {
    /// Normalize Core Image's built-in quiet zone before adding the requested margin.
    public func encoded() -> (side: Int, runs: [Run])? {
      guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
      filter.setValue(Data(value.utf8), forKey: "inputMessage")
      filter.setValue(correction.rawValue, forKey: "inputCorrectionLevel")
      guard let output = filter.outputImage,
        let image = CIContext().createCGImage(
          output, from: output.extent, format: .L8, colorSpace: CGColorSpaceCreateDeviceGray()),
        image.width == image.height, image.bitsPerPixel == 8,
        let data = image.dataProvider?.data, let bytes = CFDataGetBytePtr(data),
        CFDataGetLength(data) >= image.bytesPerRow * image.height
      else { return nil }
      defer { withExtendedLifetime(data) {} }
      let stride = image.bytesPerRow
      guard let padding = (0..<image.width).first(where: { bytes[$0 * stride + $0] < 128 }) else {
        return nil
      }
      let side = image.width - padding * 2
      guard side >= 21, side <= 177, (side - 21) % 4 == 0 else { return nil }
      let runs = runs(side: side) { row, column in
        bytes[(row + padding) * stride + column + padding] < 128
      }
      return (side + 2 * margin, runs)
    }
  }

  public struct MoleculeQRCode: View {
    private let payload: QRPayload
    private let modules: (side: Int, runs: [QRPayload.Run])?
    private let size: CGFloat
    private let logo: Image?
    private let logoSize: CGFloat?
    private let logoDescription: String?
    private let ink, paper: Color

    /// Always default to dark ink on light paper, regardless of system appearance.
    public init(
      _ payload: QRPayload, size: CGFloat = 200, logo: Image? = nil, logoSize: CGFloat? = nil,
      logoDescription: String? = nil, ink: Color? = nil, paper: Color? = nil
    ) {
      self.payload = payload
      modules = payload.encoded()
      self.size = size
      self.logo = logo
      self.logoSize = logoSize
      self.logoDescription = logoDescription
      let scanTheme = MoleculeTheme()
      self.ink = ink ?? scanTheme.color("text")
      self.paper = paper ?? scanTheme.color("surface")
    }
    public var body: some View {
      if let modules {
        let unit = size / CGFloat(modules.side)
        let mark = logoSize ?? size * 0.2
        Path { path in
          for run in modules.runs {
            path.addRect(
              CGRect(
                x: CGFloat(run.x) * unit, y: CGFloat(run.y) * unit,
                width: CGFloat(run.width) * unit, height: unit))
          }
        }
        .fill(ink, style: FillStyle(antialiased: false))
        .frame(width: size, height: size)
        .background(paper)
        .overlay {
          if let logo { logo.resizable().scaledToFit().frame(width: mark, height: mark) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(payload.label)
        .accessibilityHint(logoDescription ?? "")
      } else {
        Text(t("qrCode.error", defaultValue: "Unable to create QR code"))
      }
    }
  }

  public struct MoleculeShareLinkCard: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var link: SharedLink
    private let title, description: String?
    private let clipboard: any DeviceClipboard
    private let onProtectionChange: (Bool) -> Void

    /// The application owns the server-side access policy. This switch reports the requested change.
    public init(
      _ link: Binding<SharedLink>, title: String? = nil, description: String? = nil,
      clipboard: any DeviceClipboard = AppleClipboard(),
      onProtectionChange: @escaping (Bool) -> Void = { _ in }
    ) {
      self._link = link
      self.title = title
      self.description = description
      self.clipboard = clipboard
      self.onProtectionChange = onProtectionChange
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let title { Text(title).font(theme.headingFont) }
        if let description { Text(description) }
        MoleculeCopyLinkField(link.url, clipboard: clipboard)
        if let payload = link.qr { MoleculeQRCode(payload) }
        if link.protected != nil {
          Toggle(
            link.label,
            isOn: Binding(
              get: { link.protected ?? false },
              set: {
                link.protected = $0
                onProtectionChange($0)
              }))
        }
      }
      .padding(theme.spacing)
      .background(theme.color("surface"))
    }
  }
#endif
