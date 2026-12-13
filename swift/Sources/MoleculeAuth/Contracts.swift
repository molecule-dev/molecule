import Foundation

public struct User: Codable, Sendable, Equatable, Identifiable {
  public let id: String
  public let name: String?
  public let username: String?
  public let email: String?

  public init(id: String, name: String? = nil, username: String? = nil, email: String? = nil) {
    self.id = id
    self.name = name
    self.username = username
    self.email = email
  }
}

public enum SessionMode: String, Sendable {
  case cookie, bearer
}

public enum AuthError: Error, Equatable {
  case notSignedIn
  case twoFactorRequired
  case invalidResponse
  case invalidOAuthState
  case rejected(status: Int, key: String?)
}

public enum TwoFactorAction: String, Sendable {
  case setup, enable, disable
}

public struct TwoFactorResult: Decodable, Sendable {
  public let secret: String?
  public let twoFactorEnabled: Bool?
}

public protocol AuthProvider: Sendable {
  var user: User? { get async }
  func restore() async throws -> User?
  func signIn(email: String, password: String, twoFactorToken: String?) async throws -> User
  func signUp(email: String, password: String, username: String?) async throws -> User
  func signOut() async throws
  func updateProfile(name: String) async throws -> User
  func changePassword(currentPassword: String, newPassword: String) async throws
  func forgotPassword(email: String) async throws
  func resetPassword(token: String, password: String) async throws
}

struct Envelope: Decodable {
  let user: User?
  let props: User?
  let accessToken: String?
  let twoFactorRequired: Bool?
  let success: Bool?
}

struct Failure: Decodable {
  let errorKey: String?
}

struct OAuthTransaction {
  let provider: String
  let state: String
  let cookies: String
  let deadline: Date
}

struct Credential: Codable, Sendable {
  let header: String
  let expires: Date?
}
