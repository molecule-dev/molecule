import Foundation
import MoleculeCore

/// Native accessibility identifiers follow the same conventions as data-mol-id.
public func molId(_ component: String, _ context: String, _ qualifier: String? = nil) -> String {
  [component, context, qualifier].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "-")
}

/// Captures the ordering separately from row identity, including when a data source refreshes.
public struct TableOrdering: Sendable, Equatable {
  public private(set) var column: Int?
  public private(set) var ascending = true

  public init() {}

  public mutating func toggle(_ index: Int) {
    ascending = column == index ? !ascending : true
    column = index
  }

  public func rows<Row>(_ rows: [Row], columns: [MoleculeColumn<Row>]) -> [Row] {
    guard let column, columns.indices.contains(column) else { return rows }
    let less = columns[column].less
    return rows.sorted { ascending ? less($0, $1) : less($1, $0) }
  }
}

public struct MoleculeColumn<Row> {
  public let title: String
  public let value: (Row) -> String
  let less: (Row, Row) -> Bool

  public init(_ title: String, value: @escaping (Row) -> String, less: ((Row, Row) -> Bool)? = nil)
  {
    self.title = title
    self.value = value
    self.less = less ?? { value($0).localizedStandardCompare(value($1)) == .orderedAscending }
  }
}

/// One countdown per notification. Zero or negative duration means manual dismissal.
public struct ToastCountdown: Sendable, Equatable {
  public enum Pause: Sendable { case focus, hover, background }
  private var pauses: Set<Pause> = []
  private var started: Duration?
  private var remaining: Duration
  public private(set) var dismissed = false

  public init(duration: Duration, now: Duration) {
    remaining = max(.zero, duration)
    automatic = duration > .zero
    if duration > .zero { started = now }
  }

  public func delay(at now: Duration) -> Duration? {
    guard let started, !dismissed else { return nil }
    return max(.zero, remaining - max(.zero, now - started))
  }

  public mutating func setPaused(_ reason: Pause, _ paused: Bool, now: Duration) {
    guard !dismissed else { return }
    if paused {
      pauses.insert(reason)
      if let delay = delay(at: now) {
        remaining = delay
        started = nil
      }
    } else if pauses.remove(reason) != nil && pauses.isEmpty && automatic {
      started = now
    }
  }

  private var automatic = true

  /// Returns true only for the first dismissal.
  @discardableResult public mutating func dismiss() -> Bool {
    guard !dismissed else { return false }
    dismissed = true
    return true
  }
}

/// Mutable, value-semantic form state, suitable for SwiftUI bindings and Linux clients.
public struct AccountForm: Sendable {
  public enum Action: String, Sendable {
    case login, signup, forgot, reset, profile, changePassword
  }
  public enum Field: String, Hashable, Sendable {
    case email, password, confirmation, token, twoFactor, name, currentPassword
  }
  public let action: Action
  public var email = ""
  public var password = ""
  public var currentPassword = ""
  public var confirmation = ""
  public var token = ""
  public var twoFactor = ""
  public var name = ""
  public private(set) var needsSecondFactor = false
  public private(set) var submitting = false

  public init(_ action: Action) { self.action = action }

  public var address: String { email.trimmingCharacters(in: .whitespacesAndNewlines) }
  public var displayName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  public var resetToken: String { token.trimmingCharacters(in: .whitespacesAndNewlines) }

  public var errors: [Field: String] {
    var errors = [Field: String]()
    let required = t("forms.required", defaultValue: "This field is required")
    if [.login, .signup, .forgot].contains(action) {
      if address.isEmpty {
        errors[.email] = required
      } else if address.range(of: #"^[^\s@]+@[^\s@]+\.[^\s@]+$"#, options: .regularExpression)
        == nil
      {
        errors[.email] = t("forms.invalidEmail", defaultValue: "Invalid email address")
      }
    }
    if action == .profile && displayName.isEmpty { errors[.name] = required }
    if action == .reset && resetToken.isEmpty { errors[.token] = required }
    if action == .changePassword && currentPassword.isEmpty { errors[.currentPassword] = required }
    if action == .login {
      if password.isEmpty { errors[.password] = required }
      if needsSecondFactor && twoFactor.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        errors[.twoFactor] = required
      }
    }
    if [.signup, .reset, .changePassword].contains(action) {
      // The TypeScript API checks JavaScript string length, measured in UTF-16 code units.
      if password.utf16.count < 8 {
        errors[.password] = t(
          "forms.minLength", defaultValue: "Must be at least {{minLength}} characters"
        )
        .replacingOccurrences(of: "{{minLength}}", with: "8")
      } else if password.utf16.count > 1024 {
        errors[.password] = t(
          "forms.maxLength", defaultValue: "Must be at most {{maxLength}} characters"
        )
        .replacingOccurrences(of: "{{maxLength}}", with: "1024")
      }
      if !confirmation.utf8.elementsEqual(password.utf8) {
        errors[.confirmation] = t(
          "auth.signup.passwordsDoNotMatchPeriod", defaultValue: "Passwords do not match.")
      }
    }
    return errors
  }

  public mutating func begin() -> Bool {
    guard !submitting, errors.isEmpty else { return false }
    submitting = true
    return true
  }

  public mutating func finish(success: Bool, challenge: Bool = false) {
    submitting = false
    needsSecondFactor = !success && action == .login && (needsSecondFactor || challenge)
    twoFactor = ""
    if success {
      password = ""
      currentPassword = ""
      confirmation = ""
      token = ""
    }
  }
}
