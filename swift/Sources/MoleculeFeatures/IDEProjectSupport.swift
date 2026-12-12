import Foundation
import MoleculeCore
import Observation

/// Project-scoped adapters for the IDE's report form and public share links.
/// Only an explicit submit, create or revoke operation writes to the service.
@MainActor @Observable public final class IDEProjectSupport {
  public typealias Role = IDEPanelLogic.ShareRole
  public enum Failure: Error, Equatable {
    case invalidID, invalidReport, invalidLink, denied, busy, submissionFailed
  }
  public enum Sheet: String, Identifiable, Sendable {
    case report, shares
    public var id: String { rawValue }
  }
  public struct Report: Encodable, Sendable {
    public var title = ""
    public var description = ""
    public var steps: String?
    public var includeChat = true
    public var clientInfo: [String: String]?
    public init(title: String = "") { self.title = title }
    public var payload: Self {
      var copy = self
      copy.title = title.trimmingCharacters(in: .whitespacesAndNewlines)
      copy.description = description.trimmingCharacters(in: .whitespacesAndNewlines)
      copy.steps = steps?.trimmingCharacters(in: .whitespacesAndNewlines)
      if copy.steps?.isEmpty == true { copy.steps = nil }
      if copy.clientInfo?.isEmpty == true { copy.clientInfo = nil }
      return copy
    }
    public var valid: Bool { !payload.title.isEmpty && !payload.description.isEmpty }
  }
  public struct Receipt: Decodable, Sendable {
    public let ok: Bool
    public let url, id: String?
  }
  public struct Share: Decodable, Identifiable, Sendable {
    enum CodingKeys: String, CodingKey {
      case slug, url, role, revokedAt, expiresAt
      case remoteID = "id"
    }
    public let slug, role: String
    public let remoteID, url, revokedAt, expiresAt: String?
    public var id: String { remoteID ?? slug }
    public func destination(origin: URL) -> URL? {
      if let url, !url.isEmpty {
        guard let value = URL(string: url),
          ["https", "http"].contains(value.scheme?.lowercased() ?? ""), value.user == nil,
          value.password == nil, value.host?.isEmpty == false
        else { return nil }
        return value
      }
      guard slug.wholeMatch(of: #/[a-zA-Z0-9_-]+/#) != nil else { return nil }
      return URL(string: "/share/" + slug, relativeTo: origin)?.absoluteURL
    }
  }
  private struct Envelope: Decodable { let data: [Share]? }
  public let project: String
  public let origin: URL
  public let canCreate, canRevoke: Bool
  public let roles: [Role]
  public var role: Role
  public var sheet: Sheet?
  public var report = Report()
  public var conversationID: String?
  public private(set) var receipt: Receipt?
  public private(set) var links: [Share] = []
  public private(set) var listing = false
  public private(set) var submitting = false
  public private(set) var changing = false
  private var refreshTicket = UUID()
  private let client: AxiosHTTPClient
  private var resource: String { "/projects/" + project }
  public init(
    project: String, origin: URL, client: AxiosHTTPClient, roles: [Role] = [.viewer],
    canCreate: Bool = false, canRevoke: Bool = false
  ) throws {
    guard Self.safeID(project) else { throw Failure.invalidID }
    guard ["http", "https"].contains(origin.scheme?.lowercased() ?? ""),
      origin.host?.isEmpty == false, origin.user == nil, origin.password == nil
    else { throw Failure.invalidLink }
    self.project = project
    self.origin = origin
    self.client = client
    self.roles = roles.isEmpty ? [.viewer] : roles
    self.canCreate = canCreate
    self.canRevoke = canRevoke
    self.role = roles.first ?? .viewer
  }
  private static func safeID(_ value: String) -> Bool {
    value.wholeMatch(of: #/[a-zA-Z0-9_-]+/#) != nil
  }
  @discardableResult public func present(_ action: IDEPanelLogic.Intent) -> Bool {
    switch action {
    case .share(let requested):
      role = roles.contains(requested) ? requested : roles[0]
      sheet = .shares
    case .command(let command, let title) where ["report", "bug"].contains(command):
      receipt = nil
      report = Report(title: title)
      sheet = .report
    default: return false
    }
    return true
  }
  public func sendReport() async throws {
    guard !submitting else { throw Failure.busy }
    guard report.valid else { throw Failure.invalidReport }
    submitting = true
    defer { submitting = false }
    let query =
      conversationID.flatMap {
        $0.isEmpty ? nil : [URLQueryItem(name: "conversationId", value: $0)]
      } ?? []
    let response = try await client.request(
      .init(
        .post, resource + "/report", headers: ["Content-Type": "application/json"], params: query,
        body: JSONEncoder().encode(report.payload), retry: .disabled))
    let result = try response.decode(Receipt.self)
    guard result.ok else { throw Failure.submissionFailed }
    receipt = result
    sheet = nil
  }
  public func refresh() async throws {
    let ticket = UUID()
    refreshTicket = ticket
    listing = true
    defer { if refreshTicket == ticket { listing = false } }
    let result = try await client.get(resource + "/shares")
    guard !Task.isCancelled, refreshTicket == ticket else { return }
    let current: [Share]
    if let list = try? result.decode([Share].self) {
      current = list
    } else {
      current = try result.decode(Envelope.self).data ?? []
    }
    var known: Set<String> = []
    links = current.filter {
      ($0.revokedAt ?? "").isEmpty && known.insert($0.id).inserted
        && $0.destination(origin: origin) != nil
    }
  }
  private func invalidate() {
    refreshTicket = UUID()
    listing = false
  }
  @discardableResult public func create() async throws -> Share {
    guard canCreate, roles.contains(role) else { throw Failure.denied }
    guard !changing else { throw Failure.busy }
    changing = true
    defer { changing = false }
    let response = try await client.request(
      .init(
        .post, resource + "/shares", headers: ["Content-Type": "application/json"],
        body: JSONEncoder().encode(["role": role.rawValue]), retry: .disabled))
    let share = try response.decode(Share.self)
    guard share.destination(origin: origin) != nil else { throw Failure.invalidLink }
    invalidate()
    links.removeAll { $0.id == share.id }
    links.insert(share, at: 0)
    return share
  }
  public func revoke(_ id: String) async throws {
    guard canRevoke else { throw Failure.denied }
    guard !changing else { throw Failure.busy }
    guard Self.safeID(id), links.contains(where: { $0.remoteID == id }) else {
      throw Failure.invalidID
    }
    changing = true
    defer { changing = false }
    _ = try await client.request(.init(.delete, resource + "/shares/" + id, retry: .disabled))
    invalidate()
    links.removeAll { $0.remoteID == id }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeIDEProjectModals<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Bindable private var support: IDEProjectSupport
    private let content: Content
    private let refreshSignal: Int
    @State private var problem: String?
    @State private var confirming: String?
    public init(
      _ support: IDEProjectSupport, refreshSignal: Int = 0, @ViewBuilder content: () -> Content
    ) {
      self.support = support
      self.refreshSignal = refreshSignal
      self.content = content()
    }
    private var report: some View {
      Form {
        TextField(t("ide.chat.report.title", defaultValue: "Title"), text: $support.report.title)
        TextField(
          t("ide.chat.report.description", defaultValue: "Description"),
          text: $support.report.description, axis: .vertical)
        TextField(
          t("ide.chat.report.steps", defaultValue: "Steps to reproduce"),
          text: Binding(get: { support.report.steps ?? "" }, set: { support.report.steps = $0 }),
          axis: .vertical)
        Toggle(
          t("ide.chat.report.includeChat", defaultValue: "Include chat"),
          isOn: $support.report.includeChat)
        Button(t("ide.chat.report.submit", defaultValue: "Submit report")) {
          Task {
            do { try await support.sendReport() } catch {
              problem = t(
                "ide.chat.report.failed",
                defaultValue: "Could not submit your report. Please try again.")
            }
          }
        }.disabled(!support.report.valid || support.submitting)
      }
    }
    private var shares: some View {
      VStack(spacing: theme.spacing) {
        if support.canCreate {
          Picker(t("ide.chat.share.role", defaultValue: "Access"), selection: $support.role) {
            ForEach(support.roles, id: \.self) { role in
              Text(
                t("ide.chat.share.role." + role.rawValue, defaultValue: role.rawValue.capitalized)
              ).tag(role)
            }
          }
          Button(t("ide.chat.share.create", defaultValue: "Create link")) {
            Task {
              do { try await support.create() } catch {
                problem = t(
                  "ide.chat.share.error",
                  defaultValue: "Could not create a share link. Please try again.")
              }
            }
          }.disabled(support.changing)
        }
        if support.listing { ProgressView() }
        List(support.links) { link in
          if let url = link.destination(origin: support.origin) {
            MoleculeCopyLinkField(
              url.absoluteString,
              label: t("ide.chat.share.role." + link.role, defaultValue: link.role))
          }
          if support.canRevoke, let remote = link.remoteID {
            Button(t("ide.chat.share.revoke", defaultValue: "Revoke"), role: .destructive) {
              confirming = remote
            }.disabled(support.changing)
          }
        }
      }.task(id: refreshSignal) {
        do { try await support.refresh() } catch {
          if !Task.isCancelled {
            problem = t("ide.chat.share.loadFailed", defaultValue: "Unable to load links.")
          }
        }
      }.confirmationDialog(
        t("ide.chat.share.confirmRevoke", defaultValue: "Revoke access through this link?"),
        isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
        presenting: confirming
      ) { id in
        Button(t("ide.chat.share.revoke", defaultValue: "Revoke"), role: .destructive) {
          Task {
            do { try await support.revoke(id) } catch {
              problem = t(
                "ide.chat.share.revokeFailed",
                defaultValue: "Could not revoke that link. Please try again.")
            }
          }
        }
      }
    }
    public var body: some View {
      content.sheet(item: $support.sheet) { sheet in
        VStack(spacing: theme.spacing) {
          if let problem { Text(problem).foregroundStyle(theme.color("error")) }
          if sheet == .report { report } else { shares }
          Button(t("ide.chat.close", defaultValue: "Close")) { support.sheet = nil }
        }.padding(theme.spacing).onDisappear { problem = nil }
      }
    }
  }
#endif
