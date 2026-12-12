import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

/// Keep additional credentials in the caller's payload. They never enter
/// observable action state or get merged into the authenticated profile.
public struct FrameworkCredentials: Sendable {
  public let email: String
  public let password: String
  public let fields: [String: SocketValue]
  public init(email: String, password: String, fields: [String: SocketValue] = [:]) {
    self.email = email
    self.password = password
    self.fields = fields
  }
  public var payload: [String: SocketValue] {
    fields.merging(["email": .string(email), "password": .string(password)]) { _, credential in
      credential
    }
  }
}
public struct FrameworkPasswordChange: Sendable {
  public let currentPassword: String
  public let newPassword: String
  public init(currentPassword: String, newPassword: String) {
    self.currentPassword = currentPassword
    self.newPassword = newPassword
  }
}
public struct FrameworkPasswordReset {
  public struct Confirmation: Sendable {
    public let token: String
    public let password: String
    public init(token: String, password: String) {
      self.token = token
      self.password = password
    }
  }
  public let requestReset: FrameworkPromiseAction<String, Void>
  public let confirmReset: FrameworkPromiseAction<Confirmation, Void>
  @MainActor public func reset() {
    requestReset.reset()
    confirmReset.reset()
  }
}

extension FrameworkHooks {
  public typealias CredentialAction = FrameworkPromiseAction<
    FrameworkCredentials, FrameworkAuthClient.Session
  >
  public typealias Exchange =
    @MainActor (FrameworkCredentials) async throws -> FrameworkAuthClient.Session

  /// Supply exchange when the endpoint accepts additional credential fields.
  /// Only the latest successful exchange can install a session. Earlier calls
  /// return their own result to their caller without overwriting newer state.
  private func credentials(register: Bool, exchange: Exchange?) async throws -> CredentialAction {
    let auth = try await useAuthClient()
    var latest: UUID?
    return try await usePromise { input in
      if let exchange {
        let id = UUID()
        latest = id
        let prior = auth.getSessionRevision()
        let session = try await exchange(input)
        if latest == id && prior == auth.getSessionRevision() { try await auth.setSession(session) }
        return session
      }
      if register {
        let name: String?
        switch input.fields["username"] ?? input.fields["name"] {
        case .string(let value): name = value
        case nil: name = nil
        default: throw AuthError.invalidResponse
        }
        guard input.fields.count == (name == nil ? 0 : 1) else { throw AuthError.invalidResponse }
        return try await auth.register(email: input.email, password: input.password, name: name)
      }
      let factor: String?
      switch input.fields["twoFactorToken"] {
      case .string(let value): factor = value
      case nil: factor = nil
      default: throw AuthError.invalidResponse
      }
      guard input.fields.count == (factor == nil ? 0 : 1) else { throw AuthError.invalidResponse }
      return try await auth.login(
        email: input.email, password: input.password, twoFactorToken: factor)
    }
  }
  public func useLogin(exchange: Exchange? = nil) async throws -> CredentialAction {
    try await credentials(register: false, exchange: exchange)
  }
  public func useSignup(exchange: Exchange? = nil) async throws -> CredentialAction {
    try await credentials(register: true, exchange: exchange)
  }
  public func useChangePassword() async throws -> FrameworkPromiseAction<
    FrameworkPasswordChange, Void
  > {
    let client = try await useAuthClient()
    return try await usePromise { change in
      try await client.changePassword(
        currentPassword: change.currentPassword, newPassword: change.newPassword)
    }
  }
  public func usePasswordReset() async throws -> FrameworkPasswordReset {
    let client = try await useAuthClient()
    let request = try await usePromise { (email: String) in
      try await client.requestPasswordReset(email: email)
    }
    let confirm = try await usePromise { (value: FrameworkPasswordReset.Confirmation) in
      try await client.confirmPasswordReset(token: value.token, password: value.password)
    }
    return .init(requestReset: request, confirmReset: confirm)
  }
}
