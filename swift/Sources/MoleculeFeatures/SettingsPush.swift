import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeUI
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Bind device registration to the authenticated API root. The push bond uses
/// /api-relative URLs, so a custom base path is retained on every request.
extension PushToggle {
  public init(baseURL: URL, auth: AuthViewModel, user: String) {
    let transport = SessionTransport(auth, expectedUser: user)
    func send(_ path: String, data: Data? = nil) async throws -> Data {
      guard path.hasPrefix("/api/devices"),
        var parts = URLComponents(url: baseURL, resolvingAgainstBaseURL: false), parts.query == nil,
        parts.fragment == nil
      else { throw URLError(.badURL) }
      if parts.percentEncodedPath.hasSuffix("/") { parts.percentEncodedPath.removeLast() }
      parts.percentEncodedPath += path.dropFirst(4)
      guard let url = parts.url else { throw URLError(.badURL) }
      var request = URLRequest(url: url)
      if let data {
        request.httpMethod = "PATCH"
        request.httpBody = data
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      }
      let response = try await transport.send(request)
      guard (200..<300).contains(response.status) else { throw Failure.persistFailed }
      return response.data
    }
    self.init(get: { try await send($0) }, patch: { _ = try await send($0, data: $1) })
  }
  public func update(_ enabled: Bool, with provider: any DevicePush, web: Bool = false) async throws
  {
    do {
      if enabled { try await enable(provider, web: web) } else { try await disable(provider) }
    } catch Failure.permissionDenied {
      throw SettingsIssue(
        t("settings.pushPermissionDenied", defaultValue: "Notification permission denied."))
    } catch Failure.serverUnconfigured {
      throw SettingsIssue(
        t(
          "settings.pushServerUnavailable",
          defaultValue: "Push notifications are not configured on this server."))
    } catch is CancellationError { throw CancellationError() } catch {
      throw SettingsIssue(
        t("settings.pushUpdateFailed", defaultValue: "Could not update push notification settings.")
      )
    }
  }
}

/// One host follows auth replacements, rebuilding user-scoped transports when
/// the account changes. Views run observe() in a cancellable lifecycle task.
@MainActor @Observable public final class SettingsAccountHost {
  public private(set) var panel: AccountPanelState?
  private let auth: AuthViewModel
  private let api: URL
  private let context: SettingsPanelContext
  private let provider: (any DevicePush)?
  private let web: Bool
  private let twoFactor: Bool
  private let onProfile: (User) -> Void
  public init(
    auth: AuthViewModel, baseURL: URL, context: SettingsPanelContext,
    notifications: (any DevicePush)? = nil, web: Bool = false, twoFactor: Bool = true,
    onProfile: @escaping (User) -> Void = { _ in }
  ) {
    self.auth = auth
    self.api = baseURL
    self.context = context
    self.provider = notifications
    self.web = web
    self.twoFactor = twoFactor
    self.onProfile = onProfile
  }
  public func observe() async {
    for await snapshot in await auth.subscribe() {
      guard !Task.isCancelled else { return }
      guard let user = snapshot.user else {
        panel = nil
        continue
      }
      if let panel, panel.user.id == user.id {
        panel.receive(user)
        continue
      }
      var action: (@MainActor (Bool) async throws -> Void)?
      if let provider {
        let toggle = PushToggle(baseURL: api, auth: auth, user: user.id)
        action = { [web] enabled in try await toggle.update(enabled, with: provider, web: web) }
      }
      panel = context.panel(
        user: user, auth: auth, baseURL: api, twoFactor: twoFactor, push: action,
        onProfile: onProfile)
    }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeSettingsHost: View {
    private let host: SettingsAccountHost
    @Binding private var dark: Bool
    private let online: Bool
    public init(_ host: SettingsAccountHost, dark: Binding<Bool>, online: Bool) {
      self.host = host
      _dark = dark
      self.online = online
    }
    public var body: some View {
      Group {
        if let panel = host.panel {
          MoleculeAccountSettings(panel, dark: $dark, online: online).id(panel.user.id)
        } else {
          MoleculeCard(t("settings.account", defaultValue: "Account")) {
            TextField(t("settings.name", defaultValue: "Name"), text: .constant("")).disabled(true)
            TextField(t("settings.email", defaultValue: "Email"), text: .constant("")).disabled(
              true)
          }
        }
      }.task { await host.observe() }
    }
  }
#endif
