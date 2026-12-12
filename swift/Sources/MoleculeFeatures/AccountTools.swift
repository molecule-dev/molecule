import Foundation
import MoleculeCore

/// Character classes and limits match the app password generator contract.
public struct PasswordPolicy: Sendable, Equatable {
  public var length: Int { didSet { length = Self.clamp(length) } }
  public var uppercase = true
  public var lowercase = true
  public var digits = true
  public var symbols = true
  public var noSimilar = false
  public var noAmbiguous = false

  public init(length: Int = 20) { self.length = Self.clamp(length) }

  private static func clamp(_ value: Int) -> Int { max(8, min(64, value)) }

  public var alphabet: String {
    let lower = "abcdefghijklmnopqrstuvwxyz"
    let numbers = "0123456789"
    var pool = ""
    if uppercase { pool += lower.uppercased() }
    if lowercase { pool += lower }
    if digits { pool += numbers }
    if symbols { pool += "!@#$%^&*()-_=+[]{};:,.<>/?" }
    if pool.isEmpty { pool = lower + numbers }
    if noSimilar { pool.removeAll { "0Oo1lI".contains($0) } }
    if noAmbiguous { pool.removeAll { " '\"`~".contains($0) } }
    return pool
  }

  /// The standard library's bounded random integer uses unbiased sampling.
  public func generate() -> String {
    var random = SystemRandomNumberGenerator()
    let pool = Array(alphabet)
    return String((0..<length).map { _ in pool[Int.random(in: pool.indices, using: &random)] })
  }
}

/// A heuristic for UI feedback. Do not treat this estimate as measured entropy.
public struct PasswordAssessment: Sendable {
  public enum Rule: String, CaseIterable, Sendable {
    case length, upper, lower, digit, symbol, noCommon
  }

  public let score: Int
  public let entropyBits: Double
  public let passed: Set<Rule>

  // Match four-character fragments of the shared scorer's common-password list.
  private static let common: Set<String> = {
    let dictionary = """
      password passw0rd p@ssword p@ssw0rd 123456 12345678 123456789 1234567890 qwerty qwerty123
      qwertyuiop abc123 111111 123123 1q2w3e4r 1qaz2wsx admin administrator root welcome
      welcome1 login letmein iloveyou monkey dragon sunshine master shadow football baseball
      jordan superman batman trustno1 hello hello123 helloworld starwars princess whatever
      access flower passion michael jennifer jessica charlie donald thomas andrew joshua matthew
      daniel asdfgh asdfghjkl zxcvbn zxcvbnm qazwsx qweasd mustang harley corvette porsche
      ferrari computer internet samsung google facebook apple pokemon minecraft fortnite snoopy
      taylor tigger buster soccer hockey killer george sexy andrea horny love chocolate cookie
      summer winter spring autumn banana orange cheese pepper maggie jordan23 family freedom
      qwerty1 liverpool arsenal chelsea
      """
    var windows = Set<String>()
    for word in dictionary.split(whereSeparator: { $0.isWhitespace }) {
      for index in word.indices {
        let slice = word[index...].prefix(4)
        if slice.count == 4 { windows.insert(String(slice)) }
      }
    }
    return windows
  }()

  public init(_ value: String) {
    var rules: Set<Rule> = []
    let count = value.utf16.count
    if count >= 12 { rules.insert(.length) }
    for scalar in value.unicodeScalars {
      switch scalar.value {
      case 65...90: rules.insert(.upper)
      case 97...122: rules.insert(.lower)
      case 48...57: rules.insert(.digit)
      default: rules.insert(.symbol)
      }
    }
    let lower = value.lowercased()
    if !lower.indices.contains(where: { Self.common.contains(String(lower[$0...].prefix(4))) }) {
      rules.insert(.noCommon)
    }
    var pool = 0
    if rules.contains(.upper) { pool += 26 }
    if rules.contains(.lower) { pool += 26 }
    if rules.contains(.digit) { pool += 10 }
    if rules.contains(.symbol) { pool += 32 }
    let bits = Double(count) * log2(Double(max(1, pool)))
    var rank = [28.0, 36, 60, 80].filter { bits >= $0 }.count
    if !rules.contains(.noCommon) { rank = count <= 8 ? 0 : min(1, rank) }
    score = count < 6 ? 0 : rank
    passed = rules
    entropyBits = bits
  }
}

public struct SecretEntry: Sendable, Identifiable {
  public let id: String
  public let key: String
  public let value: String
  public var version: String?
  public var description: String?
  public var daysUntilRotation: Int?
  public var lastRotatedAt: Date?
  public var expired: Bool { (daysUntilRotation ?? 0) < 0 }

  public init(id: String, key: String, value: String) {
    self.id = id
    self.key = key
    self.value = value
  }

  public func display(revealed: Bool = false, mask: Character = "•") -> String {
    revealed ? value : String(repeating: String(mask), count: max(8, min(value.utf16.count, 24)))
  }
}

/// Confirmation is consumed once and never survives cancellation.
public struct DestructiveAction: Sendable {
  public private(set) var pending = false
  public var disabled = false { didSet { if disabled { cancel() } } }
  public var loading = false { didSet { if loading { cancel() } } }
  public var available: Bool { !disabled && !loading }
  public init() {}
  public mutating func request() { pending = available }
  public mutating func cancel() { pending = false }
  public mutating func confirm() -> Bool {
    defer { cancel() }
    return available && pending
  }
}

public struct SettingsSaveState: Sendable {
  public var disabled = false
  public private(set) var loading = false
  public private(set) var savedAt: Date?
  public private(set) var error: String?
  public var canSave: Bool { !loading && !disabled }
  public init(savedAt: Date? = nil, error: String? = nil) {
    self.savedAt = savedAt
    self.error = error
  }
  public mutating func begin() -> Bool {
    guard canSave else { return false }
    loading = true
    error = nil
    return true
  }
  public mutating func finish(at date: Date = Date(), error: String? = nil) {
    guard loading else { return }
    loading = false
    self.error = error
    if error == nil { savedAt = date }
  }
}

public struct SettingsNavigation: Sendable {
  public struct Item: Identifiable, Sendable {
    public let id: String
    public let label: String
    public let icon: String?
    public init(id: String, label: String, icon: String? = nil) {
      self.id = id
      self.label = label
      self.icon = icon
    }
  }
  public let items: [Item]
  public private(set) var activeID: String?
  public init(_ items: [Item], activeID: String? = nil) {
    var identifiers = Set<String>()
    self.items = items.filter { identifiers.insert($0.id).inserted }
    self.activeID = self.items.first { $0.id == activeID }?.id ?? self.items.first?.id
  }
  @discardableResult
  public mutating func select(_ id: String) -> Bool {
    guard items.contains(where: { $0.id == id }) else { return false }
    activeID = id
    return true
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  @MainActor private func copyCredential(_ value: String, to clipboard: any DeviceClipboard)
    -> String
  {
    do {
      try clipboard.write(text: value, html: nil)
      return t("secretRow.copied", defaultValue: "Copied!")
    } catch {
      return t("secretRow.copyFailed", defaultValue: "Copy failed")
    }
  }

  public struct MoleculePasswordGenerator: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var policy: PasswordPolicy
    @State private var generated: String
    @State private var status: String?
    private let autoCopy: Bool
    private let clipboard: any DeviceClipboard
    private let onPick: ((String) -> Void)?

    public init(
      policy: PasswordPolicy = .init(), autoCopy: Bool = false,
      clipboard: any DeviceClipboard = AppleClipboard(), onPick: ((String) -> Void)? = nil
    ) {
      _policy = State(initialValue: policy)
      _generated = State(initialValue: policy.generate())
      self.autoCopy = autoCopy
      self.clipboard = clipboard
      self.onPick = onPick
    }

    private func refresh() {
      generated = policy.generate()
      status = autoCopy ? copyCredential(generated, to: clipboard) : nil
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(verbatim: generated).privacySensitive().textSelection(.enabled)
          .accessibilityLabel(
            t("password-generator.readoutLabel", defaultValue: "Generated password"))
        HStack(spacing: theme.spacing) {
          Button(t("password-generator.copy", defaultValue: "Copy")) {
            status = copyCredential(generated, to: clipboard)
          }
          Button(t("password-generator.regenerate", defaultValue: "Regenerate"), action: refresh)
        }
        if let status { Text(status) }
        Stepper(
          t(
            "password-generator.length", values: ["length": String(policy.length)],
            defaultValue: "Length: {{length}}"), value: $policy.length, in: 8...64)
        Toggle(
          t("password-generator.toggle.uppercase", defaultValue: "Uppercase"),
          isOn: $policy.uppercase)
        Toggle(
          t("password-generator.toggle.lowercase", defaultValue: "Lowercase"),
          isOn: $policy.lowercase)
        Toggle(t("password-generator.toggle.digits", defaultValue: "Digits"), isOn: $policy.digits)
        Toggle(
          t("password-generator.toggle.symbols", defaultValue: "Symbols"), isOn: $policy.symbols)
        Toggle(
          t("password-generator.toggle.noSimilar", defaultValue: "Exclude similar characters"),
          isOn: $policy.noSimilar)
        Toggle(
          t("password-generator.toggle.noAmbiguous", defaultValue: "Exclude ambiguous characters"),
          isOn: $policy.noAmbiguous)
        if let onPick {
          Button(t("password-generator.pick", defaultValue: "Use this password")) {
            onPick(generated)
          }
        }
      }
      .onChange(of: policy) { refresh() }
      .onChange(of: autoCopy, initial: true) { if autoCopy { refresh() } }
      .task(id: status) {
        guard status != nil else { return }
        do {
          try await Task.sleep(for: .milliseconds(1500))
          status = nil
        } catch { return }
      }
    }
  }

  public struct MoleculePasswordStrengthMeter: View {
    @Environment(\.moleculeTheme) private var theme
    private let result: PasswordAssessment
    private let minScore: Int
    private let showLabel: Bool
    private let showChecklist: Bool
    private let onScore: ((Int) -> Void)?

    public init(
      password: String, minScore: Int = 2, showLabel: Bool = true, showChecklist: Bool = false,
      onScore: ((Int) -> Void)? = nil
    ) {
      result = PasswordAssessment(password)
      self.minScore = minScore
      self.showLabel = showLabel
      self.showChecklist = showChecklist
      self.onScore = onScore
    }

    private func ruleLabel(_ rule: PasswordAssessment.Rule) -> String {
      let label: String
      switch rule {
      case .upper: label = "Uppercase letter"
      case .lower: label = "Lowercase letter"
      case .digit: label = "Number"
      case .symbol: label = "Symbol"
      case .length: label = "At least 12 characters"
      case .noCommon: label = "No common passwords"
      }
      return t("passwordStrengthMeter.rule." + rule.rawValue, defaultValue: label)
    }

    public var body: some View {
      let label = t(
        "passwordStrengthMeter.label.\(result.score)",
        defaultValue: ["Very weak", "Weak", "Fair", "Good", "Strong"][result.score])
      VStack(alignment: .leading, spacing: theme.spacing) {
        ProgressView(value: Double(result.score), total: 4)
          .tint(theme.color(result.score >= minScore ? "success" : "error"))
          .accessibilityLabel(
            t("passwordStrengthMeter.barLabel", defaultValue: "Password strength")
          )
          .accessibilityValue(label)
        if showLabel { Text(label) }
        if showChecklist {
          ForEach(PasswordAssessment.Rule.allCases, id: \.self) { rule in
            let passed = result.passed.contains(rule)
            Label(ruleLabel(rule), systemImage: passed ? "checkmark.circle" : "circle")
              .accessibilityValue(
                passed ? t("ui.yes", defaultValue: "Yes") : t("ui.no", defaultValue: "No"))
          }
        }
      }
      .onChange(of: result.score, initial: true) { onScore?(result.score) }
    }
  }

  public struct MoleculeSecretRow: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.scenePhase) private var phase
    @State private var revealed = false
    @State private var status: String?
    private let secret: SecretEntry
    private let mask: Character
    private let clipboard: any DeviceClipboard
    private let onRotate: ((SecretEntry) -> Void)?
    private let onDelete: ((SecretEntry) -> Void)?

    public init(
      _ secret: SecretEntry, mask: Character = "•",
      clipboard: any DeviceClipboard = AppleClipboard(),
      onRotate: ((SecretEntry) -> Void)? = nil, onDelete: ((SecretEntry) -> Void)? = nil
    ) {
      self.secret = secret
      self.mask = mask
      self.clipboard = clipboard
      self.onRotate = onRotate
      self.onDelete = onDelete
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(secret.key).font(theme.headingFont)
        if let description = secret.description { Text(description) }
        Text(verbatim: secret.display(revealed: revealed, mask: mask)).privacySensitive()
        if let version = secret.version { Text(verbatim: "v" + version) }
        if let days = secret.daysUntilRotation {
          if secret.expired {
            Text(t("secretRow.expired", defaultValue: "Expired")).foregroundStyle(
              theme.color("error"))
          } else {
            Text(
              t(
                "secretRow.rotateIn", values: ["days": String(days)],
                defaultValue: "Rotate in {{days}}d"))
          }
        }
        if let date = secret.lastRotatedAt {
          LabeledContent(
            t("secretRow.lastRotated", defaultValue: "Last rotated"), value: date.formatted())
        }
        HStack(spacing: theme.spacing) {
          Button(
            revealed
              ? t("secretRow.hide", defaultValue: "Hide")
              : t("secretRow.show", defaultValue: "Show")
          ) { revealed.toggle() }
          Button(status ?? t("secretRow.copy", defaultValue: "Copy")) {
            status = copyCredential(secret.value, to: clipboard)
          }
          if let onRotate {
            Button(t("secretRow.rotate", defaultValue: "Rotate")) { onRotate(secret) }
          }
          if let onDelete {
            Button(t("secretRow.delete", defaultValue: "Delete"), role: .destructive) {
              onDelete(secret)
            }
          }
        }
      }
      .onChange(of: phase) { if phase != .active { revealed = false } }
      .onChange(of: secret.id) {
        revealed = false
        status = nil
      }
      .onChange(of: secret.value) {
        revealed = false
        status = nil
      }
      .task(id: status) {
        guard status != nil else { return }
        do {
          try await Task.sleep(for: .milliseconds(1500))
          status = nil
        } catch { return }
      }
    }
  }

  public struct MoleculeDangerZone<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var intent = DestructiveAction()
    private let title: String
    private let description: String
    private let actionLabel: String
    private let loading: Bool
    private let disabled: Bool
    private let content: Content
    private let action: () -> Void

    public init(
      _ title: String, description: String, actionLabel: String, loading: Bool = false,
      disabled: Bool = false,
      @ViewBuilder content: () -> Content = { EmptyView() }, action: @escaping () -> Void
    ) {
      self.title = title
      self.description = description
      self.actionLabel = actionLabel
      self.loading = loading
      self.disabled = disabled
      self.content = content()
      self.action = action
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
        Text(description)
        content
        if loading { ProgressView() }
        if intent.pending {
          HStack(spacing: theme.spacing) {
            Button(t("confirm.cancel", defaultValue: "Cancel")) { intent.cancel() }
            Button(actionLabel, role: .destructive) {
              if !loading && !disabled && intent.confirm() { action() }
            }
          }.accessibilityLabel(t("confirm.title", defaultValue: "Confirm action"))
        } else {
          Button(actionLabel, role: .destructive) { intent.request() }
        }
      }
      .disabled(loading || disabled)
      .onChange(of: loading, initial: true) { intent.loading = loading }
      .onChange(of: disabled, initial: true) { intent.disabled = disabled }
      .onChange(of: title) { intent.cancel() }
    }
  }

  public struct MoleculeSettingsActionsBar<Leading: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var save = SettingsSaveState()
    private let disabled: Bool
    private let loading: Bool
    private let savedAt: Date?
    private let error: String?
    private let leading: Leading
    private let onSave: @MainActor () async throws -> Void
    private let onCancel: (() -> Void)?

    /// Attach with safeAreaInset(edge: .bottom) for sticky placement.
    public init(
      disabled: Bool = false, loading: Bool = false, savedAt: Date? = nil, error: String? = nil,
      @ViewBuilder leading: () -> Leading = { EmptyView() },
      onCancel: (() -> Void)? = nil, onSave: @escaping @MainActor () async throws -> Void
    ) {
      self.disabled = disabled
      self.loading = loading
      self.savedAt = savedAt
      self.error = error
      self.leading = leading()
      self.onSave = onSave
      self.onCancel = onCancel
    }

    private var busy: Bool { loading || save.loading }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        leading
        if let message = error ?? save.error { Text(message).foregroundStyle(theme.color("error")) }
        if let date = savedAt ?? save.savedAt {
          TimelineView(.periodic(from: date, by: 1)) { context in
            let relative = RelativeDateTimeFormatter().localizedString(
              for: date, relativeTo: context.date)
            Text(t("settingsActions.saved", values: ["at": relative], defaultValue: "Saved {{at}}"))
          }
        }
        HStack(spacing: theme.spacing) {
          if let onCancel {
            Button(t("settingsActions.cancel", defaultValue: "Cancel"), action: onCancel).disabled(
              busy)
          }
          Button(
            busy
              ? t("settingsActions.saving", defaultValue: "Saving…")
              : t("settingsActions.save", defaultValue: "Save changes")
          ) {
            guard !disabled, !loading, save.begin() else { return }
            Task { @MainActor in
              do {
                try await onSave()
                save.finish()
              } catch { save.finish(error: error.localizedDescription) }
            }
          }.disabled(busy || disabled)
        }
      }
      .padding(theme.spacing).background(theme.color("surface"))
    }
  }

  public struct MoleculeSettingsContainer<Header: View, Footer: View, Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var menu: SettingsNavigation
    private let header: Header
    private let footer: Footer
    private let content: (String) -> Content

    public init(
      menu: Binding<SettingsNavigation>, @ViewBuilder header: () -> Header = { EmptyView() },
      @ViewBuilder footer: () -> Footer = { EmptyView() },
      @ViewBuilder content: @escaping (String) -> Content
    ) {
      _menu = menu
      self.header = header()
      self.footer = footer()
      self.content = content
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        header
        NavigationSplitView {
          List(
            selection: Binding<String?>(
              get: { menu.activeID }, set: { if let id = $0 { menu.select(id) } })
          ) {
            ForEach(menu.items) { item in
              NavigationLink(value: item.id) {
                if let icon = item.icon {
                  Label(item.label, systemImage: icon)
                } else {
                  Text(item.label)
                }
              }
            }
          }
          .accessibilityLabel(t("settingsContainer.aria.settings", defaultValue: "Settings"))
          footer
        } detail: {
          ScrollView {
            if let id = menu.activeID { content(id).id(id) }
          }
        }
      }
    }
  }

  public struct MoleculeSettingsSection<Content: View, Footer: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let title: String
    private let description: String?
    private let content: Content
    private let footer: Footer

    public init(
      _ title: String, description: String? = nil,
      @ViewBuilder footer: () -> Footer = { EmptyView() }, @ViewBuilder content: () -> Content
    ) {
      self.title = title
      self.description = description
      self.footer = footer()
      self.content = content()
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
        if let description { Text(description) }
        content
        footer
      }.padding(theme.spacing).background(theme.color("surface"))
    }
  }
#endif
