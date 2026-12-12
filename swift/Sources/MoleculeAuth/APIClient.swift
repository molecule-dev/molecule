import Foundation
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct RequestPolicy: Sendable {
  public var maxRetries = 2
  public var baseDelay = 0.3
  public var maximumDelay = 5.0
  public var statuses: Set<Int> = [502, 503, 504]
  public init() {}
  public func repeatable(_ request: URLRequest) -> Bool {
    guard request.httpBodyStream == nil else { return false }
    switch request.httpMethod?.uppercased() {
    case "GET", "HEAD", "PUT", "DELETE", "OPTIONS": return true
    case "POST", "PATCH":
      return request.value(forHTTPHeaderField: "Idempotency-Key")?.trimmingCharacters(
        in: .whitespacesAndNewlines
      ).isEmpty == false
    default: return false
    }
  }
  public func delay(
    attempt: Int, after: String?, now: Date = Date(), random: Double = Double.random(in: 0...1)
  ) -> Duration {
    let ceiling = maximumDelay.isFinite ? max(0, maximumDelay) : 5
    if let after {
      if let seconds = Double(after), seconds.isFinite, seconds >= 0 {
        return .seconds(min(ceiling, seconds))
      }
      let formatter = DateFormatter()
      formatter.locale = Locale(identifier: "en_US_POSIX")
      formatter.timeZone = TimeZone(secondsFromGMT: 0)
      formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
      if let instant = formatter.date(from: after) {
        return .seconds(max(0, min(ceiling, instant.timeIntervalSince(now))))
      }
    }
    let base = baseDelay.isFinite ? max(0, baseDelay) : 0.3
    return .seconds(
      min(ceiling, max(base / 2, random * base * pow(2, Double(max(0, min(attempt, 32)))))))
  }
}

public actor APIClient: HTTPTransport {
  public static let bond = Bond<any HTTPTransport>("http")
  public struct Rejection: Error, Sendable { public let response: HTTPResult }
  public enum Method: String, Sendable {
    case get = "GET"
    case post = "POST"
    case patch = "PATCH"
    case put = "PUT"
    case delete = "DELETE"
    case head = "HEAD"
    case options = "OPTIONS"
  }
  public typealias Before = @Sendable (URLRequest) async throws -> URLRequest
  public typealias After = @Sendable (HTTPResult) async throws -> HTTPResult
  public typealias Recovery = @Sendable (any Error) async throws -> HTTPResult?
  private let root: URL
  package nonisolated var baseURL: URL { root }
  private let transport: any HTTPTransport
  private let policy: RequestPolicy
  private var headers: [String: String]
  private var interceptors = [(id: UUID, before: Before?, after: After?, recover: Recovery?)]()
  public init(
    baseURL: URL, headers: [String: String] = [:], policy: RequestPolicy = RequestPolicy(),
    transport: any HTTPTransport = HTTPClient()
  ) {
    root = baseURL
    self.headers = headers
    self.policy = policy
    self.transport = transport
  }
  public func setHeader(_ key: String, _ value: String?) {
    headers = headers.filter { $0.key.caseInsensitiveCompare(key) != .orderedSame }
    headers[key] = value
  }
  @discardableResult public func intercept(
    before: Before? = nil, after: After? = nil, recover: Recovery? = nil
  ) -> UUID {
    let id = UUID()
    interceptors.append((id, before, after, recover))
    return id
  }
  public func eject(_ id: UUID) { interceptors.removeAll { $0.id == id } }
  private func validate(_ url: URL?) throws {
    guard let url, let host = root.host, host.lowercased() == url.host?.lowercased(),
      root.scheme == url.scheme, root.port == url.port, url.user == nil, url.password == nil,
      url.fragment == nil,
      url.scheme == "https"
        || (url.scheme == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(host))
    else { throw URLError(.badURL) }
  }
  public func send(_ input: URLRequest) async throws -> HTTPResult {
    var request = input
    try validate(request.url)
    for (key, value) in headers where request.value(forHTTPHeaderField: key) == nil {
      request.setValue(value, forHTTPHeaderField: key)
    }
    let chain = interceptors
    for hook in chain { if let before = hook.before { request = try await before(request) } }
    try validate(request.url)
    let repeatable = policy.repeatable(request)
    var attempt = 0
    do {
      while true {
        try Task.checkCancellation()
        let result: HTTPResult
        do { result = try await transport.send(request) } catch let error as URLError
          where repeatable && attempt < policy.maxRetries
          && [.timedOut, .networkConnectionLost, .cannotConnectToHost].contains(error.code)
        {
          try await Task.sleep(for: policy.delay(attempt: attempt, after: nil))
          attempt += 1
          continue
        }
        if repeatable, attempt < policy.maxRetries, policy.statuses.contains(result.status) {
          try await Task.sleep(
            for: policy.delay(attempt: attempt, after: result.header("Retry-After")))
          attempt += 1
          continue
        }
        guard (200..<300).contains(result.status) else { throw Rejection(response: result) }
        var reply = result
        for hook in chain { if let after = hook.after { reply = try await after(reply) } }
        return reply
      }
    } catch {
      try Task.checkCancellation()
      for hook in chain {
        if let recover = hook.recover, let result = try await recover(error) { return result }
      }
      throw error
    }
  }
  public func request(
    _ method: Method, _ path: String, query: [URLQueryItem] = [], body: Data? = nil,
    headers: [String: String] = [:]
  ) async throws -> HTTPResult {
    guard !path.split(separator: "/").contains("..") else { throw URLError(.badURL) }
    var url = root.appendingPathComponent(path)
    if !query.isEmpty { url.append(queryItems: query) }
    var request = URLRequest(url: url)
    request.httpMethod = method.rawValue
    request.httpBody = body
    request.allHTTPHeaderFields = headers
    return try await send(request)
  }
  public func json<Response: Decodable & Sendable>(
    _ method: Method, _ path: String, query: [URLQueryItem] = [],
    body: (any Encodable & Sendable)? = nil, as type: Response.Type
  ) async throws -> Response {
    var headers = ["Accept": "application/json"]
    if body != nil { headers["Content-Type"] = "application/json" }
    let result = try await request(
      method, path, query: query, body: try body.map { try JSONEncoder().encode($0) },
      headers: headers)
    return try JSONDecoder().decode(type, from: result.data)
  }
}
