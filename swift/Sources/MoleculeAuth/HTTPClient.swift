import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Implement this protocol to supply a transport without implicit cookies or redirects.
public protocol HTTPTransport: Sendable {
  func send(_ request: URLRequest) async throws -> HTTPResult
}

public struct HTTPResult: Sendable {
  public let status: Int
  public let data: Data
  public let headers: [String: String]

  public init(status: Int, data: Data, headers: [String: String] = [:]) {
    self.status = status
    self.data = data
    self.headers = headers
  }

  public func header(_ name: String) -> String? {
    headers.first { $0.key.caseInsensitiveCompare(name) == .orderedSame }?.value
  }

  // Some FoundationNetworking versions combine Set-Cookie lines. A comma in Expires
  // is not a separator, so split only immediately before another cookie name.
  func cookies(at url: URL, names: Set<String>) throws -> [HTTPCookie] {
    guard let header = header("Set-Cookie") else { return [] }
    let separator = try NSRegularExpression(pattern: #",\s*(?=[^;,=\s]+=)"#)
    let lines = separator.stringByReplacingMatches(
      in: header, range: NSRange(header.startIndex..., in: header), withTemplate: "\n")
    return lines.split(separator: "\n").flatMap {
      HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": String($0)], for: url)
    }.filter { cookie in
      names.contains(cookie.name)
        && (!cookie.isSecure || url.scheme == "https")
        && (!cookie.name.hasPrefix("__Host-") || (cookie.isSecure && cookie.path == "/"))
        && !cookie.value.isEmpty
        && (cookie.expiresDate ?? .distantFuture) > Date()
    }
  }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

/// Isolates credentials from WebViews and other API instances in this process.
public final class HTTPClient: HTTPTransport {
  private let session: URLSession

  public init(timeout: TimeInterval = 30) {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = timeout
    session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
  }

  deinit { session.invalidateAndCancel() }

  public func send(_ request: URLRequest) async throws -> HTTPResult {
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    var fields: [String: String] = [:]
    for (name, value) in http.allHeaderFields {
      if let key = name as? String, let field = value as? String { fields[key] = field }
    }
    return HTTPResult(status: http.statusCode, data: data, headers: fields)
  }
}
