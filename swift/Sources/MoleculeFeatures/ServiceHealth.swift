import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct ServiceHealth: Codable, Sendable {
  public enum Status: String, Codable, Sendable { case operational, degraded, down, unknown }
  public struct Service: Codable, Sendable, Identifiable {
    public let id, name, url: String
    public let groupName, lastCheckedAt: String?
    public let status: Status
    public let latencyMs: Double?
  }
  public struct Incident: Codable, Sendable, Identifiable {
    public enum Severity: String, Codable, Sendable { case minor, major, critical }
    public enum Stage: String, Codable, Sendable {
      case investigating, identified, monitoring, resolved
    }
    public let id, serviceId, title, startedAt, createdAt, updatedAt: String
    public let serviceName, description, resolvedAt: String?
    public let severity: Severity
    public let status: Stage
  }
  public struct Uptime: Codable, Sendable {
    public struct Window: Codable, Sendable {
      public let window: String
      public let uptimePct, avgLatencyMs: Double
      public let totalChecks, upChecks: Int
    }
    public let serviceId, serviceName: String
    public let windows: [Window]
  }
  public let status: Status
  public let services: [Service]
  public let activeIncidents: [Incident]
  public let lastUpdated: String
  public static let bond = Bond<any StatusDashboard>("status-dashboard")
}

public protocol StatusDashboard: Sendable {
  func status() async throws -> ServiceHealth
  func incidents(stage: ServiceHealth.Incident.Stage?, limit: Int?) async throws -> [ServiceHealth
    .Incident]
  func uptime(serviceID: String?) async throws -> [ServiceHealth.Uptime]
  func updates(interval: Duration) async -> AsyncStream<ServiceHealth>
  func stopPolling() async
}
public actor HTTPDashboard: StatusDashboard {
  public struct Failure: LocalizedError {
    public let status: Int
    public var errorDescription: String? {
      t(
        "statusDashboard.error.fetchFailed", values: ["status": String(status)],
        defaultValue: "HTTP {{status}}")
    }
  }
  private let base: URL
  private let headers: [String: String]
  private let http: any HTTPTransport
  private var jobs = [UUID: Task<Void, Never>]()
  public init(base: URL, headers: [String: String] = [:], http: any HTTPTransport = HTTPClient()) {
    self.base = base
    self.headers = headers
    self.http = http
  }
  private func request(_ path: String, items: [URLQueryItem] = []) async throws -> HTTPResult {
    var url = base.appendingPathComponent("status")
    if !path.isEmpty { url.appendPathComponent(path) }
    if !items.isEmpty { url.append(queryItems: items) }
    var request = URLRequest(url: url)
    request.allHTTPHeaderFields = headers
    let result = try await http.send(request)
    guard (200..<300).contains(result.status) else { throw Failure(status: result.status) }
    return result
  }
  public func status() async throws -> ServiceHealth {
    let result = try await request("")
    return try JSONDecoder().decode(ServiceHealth.self, from: result.data)
  }
  public func incidents(stage: ServiceHealth.Incident.Stage? = nil, limit: Int? = nil) async throws
    -> [ServiceHealth.Incident]
  {
    struct Payload: Decodable { let incidents: [ServiceHealth.Incident]? }
    var items = [URLQueryItem]()
    if let stage { items.append(URLQueryItem(name: "status", value: stage.rawValue)) }
    if let limit, limit > 0 { items.append(URLQueryItem(name: "limit", value: String(limit))) }
    do {
      let result = try await request("incidents", items: items)
      return try JSONDecoder().decode(Payload.self, from: result.data).incidents ?? []
    } catch is Failure { return [] }
  }
  public func uptime(serviceID: String? = nil) async throws -> [ServiceHealth.Uptime] {
    struct Payload: Decodable { let uptime: [ServiceHealth.Uptime]? }
    do {
      let result = try await request(
        "uptime", items: serviceID.map { [URLQueryItem(name: "serviceId", value: $0)] } ?? [])
      return try JSONDecoder().decode(Payload.self, from: result.data).uptime ?? []
    } catch is Failure { return [] }
  }
  public func updates(interval: Duration = .seconds(30)) -> AsyncStream<ServiceHealth> {
    let id = UUID()
    let (stream, listener) = AsyncStream<ServiceHealth>.makeStream(
      bufferingPolicy: .bufferingNewest(1))
    listener.onTermination = { [weak self] _ in Task { await self?.stop(id) } }
    jobs[id] = Task { [weak self] in
      defer { listener.finish() }
      while !Task.isCancelled, self != nil {
        if let snapshot = try? await self?.status(), !Task.isCancelled { listener.yield(snapshot) }
        do { try await Task.sleep(for: max(.milliseconds(100), interval)) } catch { return }
      }
    }
    return stream
  }
  private func stop(_ id: UUID) { jobs.removeValue(forKey: id)?.cancel() }
  public func stopPolling() {
    for task in jobs.values { task.cancel() }
    jobs.removeAll()
  }
}
