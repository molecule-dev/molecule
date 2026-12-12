import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct FrameworkHTTPFailure: LocalizedError, Equatable, Sendable {
  /// Transport failures carry status zero. Non-HTTP errors have no status.
  public let status: Int?
  public let message: String
  public let body: Data?
  public var errorDescription: String? { message }
  fileprivate init(_ status: Int?, _ message: String, body: Data? = nil) {
    self.status = status
    self.message = message
    self.body = body
  }
  fileprivate init(_ error: Error) {
    if let failure = error as? Self {
      self = failure
    } else if let failure = error as? APIClient.Rejection {
      self.init(response: failure.response)
    } else {
      self.init(0, error.localizedDescription)
    }
  }
  fileprivate init(response: HTTPResult) {
    self.init(response.status, "Request failed with status \(response.status)", body: response.data)
  }
}

public struct FrameworkHTTPOptions: Sendable {
  public var immediate: Bool
  public var data: SocketValue?
  public var params: [String: SocketValue]
  public var headers: [String: String]
  /// Request timeout, in milliseconds.
  public var timeout: Int?
  public var withCredentials: Bool
  public var onSuccess: (@MainActor @Sendable (SocketValue) -> Void)?
  public var onError: (@MainActor @Sendable (FrameworkHTTPFailure) -> Void)?
  public init(
    immediate: Bool = false, data: SocketValue? = nil, params: [String: SocketValue] = [:],
    headers: [String: String] = [:], timeout: Int? = nil, withCredentials: Bool = false,
    onSuccess: (@MainActor @Sendable (SocketValue) -> Void)? = nil,
    onError: (@MainActor @Sendable (FrameworkHTTPFailure) -> Void)? = nil
  ) {
    self.immediate = immediate
    self.data = data
    self.params = params
    self.headers = headers
    self.timeout = timeout
    self.withCredentials = withCredentials
    self.onSuccess = onSuccess
    self.onError = onError
  }
}

@MainActor public final class FrameworkHTTPClient: HTTPTransport {
  public struct Response: Sendable {
    public let method, url: String
    public let status: Int
    public let data: SocketValue
    public let headers: [String: String]
    public var statusText: String { String(status) }
  }
  public struct AuthEvent: Sendable, Equatable {
    public let method, url: String
    public let sentCredentials: Bool
  }
  public typealias AuthObserver = @MainActor @Sendable (AuthEvent) -> Void
  private let transport: any HTTPTransport
  private let root: URL?
  public var baseURL: String { root?.absoluteString ?? "" }
  public var defaultHeaders: [String: String]
  private var token: String?
  private var before: [(UUID, APIClient.Before)] = []
  private var after: [(UUID, APIClient.After)] = []
  private var recovery: [(UUID, APIClient.Recovery)] = []
  private var listeners: [(UUID, AuthObserver)] = []
  /// A nil base URL allows relative routes only, for a provider that resolves
  /// paths independently. Runtime API clients supply their own origin.
  public init(_ transport: any HTTPTransport, baseURL: URL? = nil, headers: [String: String] = [:])
  {
    self.transport = transport
    root =
      baseURL ?? (transport as? APIClient)?.baseURL ?? (transport as? BootstrapHTTP)?.baseURL
    defaultHeaders = headers
  }
  public func getAuthToken() -> String? { token }
  public func setAuthToken(_ value: String?) { token = value }
  @discardableResult public func onAuthError(_ listener: @escaping AuthObserver) -> UUID {
    let id = UUID()
    listeners.append((id, listener))
    return id
  }
  @discardableResult public func addRequestInterceptor(_ callback: @escaping APIClient.Before)
    -> UUID
  {
    let id = UUID()
    before.append((id, callback))
    return id
  }
  @discardableResult public func addResponseInterceptor(_ callback: @escaping APIClient.After)
    -> UUID
  {
    let id = UUID()
    after.append((id, callback))
    return id
  }
  @discardableResult public func addErrorInterceptor(_ callback: @escaping APIClient.Recovery)
    -> UUID
  {
    let id = UUID()
    recovery.append((id, callback))
    return id
  }
  public func remove(_ id: UUID) {
    before.removeAll { $0.0 == id }
    after.removeAll { $0.0 == id }
    recovery.removeAll { $0.0 == id }
    listeners.removeAll { $0.0 == id }
  }
  private func validate(_ url: URL?) throws {
    guard let url, url.user == nil, url.password == nil, url.fragment == nil,
      !url.pathComponents.contains(".."), !url.absoluteString.contains("\\")
    else { throw URLError(.badURL) }
    if let root {
      guard MoleculeUtilities.isInternalURL(url.absoluteString, origin: root),
        root.scheme == "https"
          || (root.scheme == "http"
            && ["127.0.0.1", "localhost", "[::1]"].contains(root.host ?? ""))
      else { throw URLError(.badURL) }
    } else if url.scheme != nil || url.host != nil {
      throw URLError(.badURL)
    }
  }
  private func address(_ raw: String, params: [String: SocketValue]) throws -> URL {
    guard !raw.isEmpty, !raw.contains("\\"), !raw.hasPrefix("//"),
      var parts = URLComponents(string: raw), parts.fragment == nil
    else { throw URLError(.badURL) }
    if let root, parts.scheme == nil {
      let prefix = root.path.replacing(/\/+$/, with: "")
      let path = parts.path
      if path != prefix && !path.hasPrefix(prefix + "/") {
        parts.percentEncodedPath =
          (URLComponents(url: root, resolvingAgainstBaseURL: true)?.percentEncodedPath ?? "")
          .replacing(/\/+$/, with: "") + "/" + parts.percentEncodedPath.drop(while: { $0 == "/" })
      }
      parts.scheme = root.scheme
      parts.host = root.host
      parts.port = root.port
    }
    var items = [URLQueryItem]()
    for name in params.keys.sorted() {
      guard let value = params[name], value != .null else { continue }
      let list: [SocketValue]
      if case .array(let array) = value { list = array } else { list = [value] }
      for element in list {
        let text: String
        if case .string(let s) = element {
          text = s
        } else {
          text = String(decoding: try JSONEncoder().encode(element), as: UTF8.self)
        }
        items.append(.init(name: name, value: text))
      }
    }
    if !items.isEmpty {
      let current = parts.percentEncodedQuery ?? ""
      parts.percentEncodedQuery =
        (current.isEmpty ? "" : current + "&") + MoleculeUtilities.toQueryString(items).dropFirst()
    }
    guard let url = parts.url else { throw URLError(.badURL) }
    try validate(url)
    return url
  }
  public func send(_ input: URLRequest) async throws -> HTTPResult {
    var outgoing = input
    try validate(input.url)
    for (name, value) in defaultHeaders where outgoing.value(forHTTPHeaderField: name) == nil {
      outgoing.setValue(value, forHTTPHeaderField: name)
    }
    if let token, !token.isEmpty, outgoing.value(forHTTPHeaderField: "Authorization") == nil {
      guard token.utf8.allSatisfy({ $0 > 32 && $0 < 127 }) else { throw URLError(.badURL) }
      outgoing.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
    }
    for (_, callback) in before { outgoing = try await callback(outgoing) }
    try validate(outgoing.url)
    do {
      var response = try await transport.send(outgoing)
      guard (200..<300).contains(response.status) else {
        throw FrameworkHTTPFailure(response: response)
      }
      for (_, callback) in after { response = try await callback(response) }
      return response
    } catch {
      let issue = FrameworkHTTPFailure(error)
      if issue.status == 401 {
        let event = AuthEvent(
          method: outgoing.httpMethod ?? "GET",
          url: IntegrationPrivacy.text(outgoing.url?.absoluteString ?? ""),
          sentCredentials: outgoing.httpShouldHandleCookies
            || outgoing.value(forHTTPHeaderField: "Authorization")?.isEmpty == false
            || outgoing.value(forHTTPHeaderField: "Cookie")?.isEmpty == false)
        for (_, callback) in listeners { callback(event) }
      }
      for (_, callback) in recovery {
        if let response = try await callback(issue) { return response }
      }
      throw issue
    }
  }
  public func request(_ method: String, _ url: String, _ options: FrameworkHTTPOptions = .init())
    async throws -> Response
  {
    guard ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(method) else {
      throw FrameworkHTTPFailure(nil, "Unsupported method: " + method)
    }
    var outgoing = URLRequest(url: try address(url, params: options.params))
    outgoing.httpMethod = method
    outgoing.allHTTPHeaderFields = options.headers
    outgoing.httpShouldHandleCookies = options.withCredentials
    if let timeout = options.timeout, timeout > 0 {
      outgoing.timeoutInterval = Double(timeout) / 1000
    }
    if let data = options.data, method != "GET" {
      outgoing.httpBody = try JSONEncoder().encode(data)
      if outgoing.value(forHTTPHeaderField: "Content-Type") == nil {
        outgoing.setValue("application/json", forHTTPHeaderField: "Content-Type")
      }
    }
    let raw = try await send(outgoing)
    let data: SocketValue =
      raw.data.isEmpty
      ? .null
      : (try? JSONDecoder().decode(SocketValue.self, from: raw.data))
        ?? .string(String(decoding: raw.data, as: UTF8.self))
    return Response(method: method, url: url, status: raw.status, data: data, headers: raw.headers)
  }
  public func get(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws -> Response
  { try await request("GET", url, options) }
  public func post(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws
    -> Response
  { try await request("POST", url, options) }
  public func put(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws -> Response
  { try await request("PUT", url, options) }
  public func patch(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws
    -> Response
  { try await request("PATCH", url, options) }
  public func delete(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws
    -> Response
  { try await request("DELETE", url, options) }
}

/// State belongs to the most recent request. Each caller still receives its
/// own result and callbacks while mounted, including after a reset.
@MainActor @Observable public final class FrameworkHTTPResource {
  @MainActor public final class Execute {
    private weak var owner: FrameworkHTTPResource?
    fileprivate init(_ owner: FrameworkHTTPResource) { self.owner = owner }
    @discardableResult public func callAsFunction() async -> SocketValue? {
      guard let owner, owner.mounted else { return nil }
      let task = owner.start()
      return await withTaskCancellationHandler {
        await task.value
      } onCancel: {
        task.cancel()
      }
    }
  }
  @MainActor public final class Reset {
    private weak var owner: FrameworkHTTPResource?
    fileprivate init(_ owner: FrameworkHTTPResource) { self.owner = owner }
    public func callAsFunction() { owner?.clear() }
  }
  @ObservationIgnored public private(set) lazy var execute = Execute(self)
  @ObservationIgnored public private(set) lazy var reset = Reset(self)
  public private(set) var data: SocketValue?
  public private(set) var error: FrameworkHTTPFailure?
  public private(set) var loading = false
  public private(set) var mounted = true
  private let client: FrameworkHTTPClient
  private var method: String
  private var url: String
  private var options: FrameworkHTTPOptions
  @ObservationIgnored private var current: Task<SocketValue?, Never>?
  @ObservationIgnored private var generation = UUID()
  fileprivate init(
    _ client: FrameworkHTTPClient, _ method: String, _ url: String, _ options: FrameworkHTTPOptions
  ) {
    self.client = client
    self.method = method
    self.url = url
    self.options = options
  }
  public func update(_ method: String, _ url: String, _ options: FrameworkHTTPOptions = .init()) {
    guard mounted else { return }
    if self.method != method || self.url != url { execute = Execute(self) }
    self.method = method
    self.url = url
    self.options = options
  }
  @discardableResult public func start() -> Task<SocketValue?, Never> {
    guard mounted else { return Task { nil } }
    let id = UUID()
    generation = id
    loading = true
    error = nil
    let task = Task<SocketValue?, Never> { [weak self, method, url, client, options] in
      do {
        try Task.checkCancellation()
        let value = try await client.request(method, url, options).data
        try Task.checkCancellation()
        if let self, self.mounted {
          if self.generation == id {
            self.data = value
            self.loading = false
            self.error = nil
          }
          options.onSuccess?(value)
        }
        return value
      } catch {
        let issue = FrameworkHTTPFailure(error)
        if let self, self.mounted {
          if self.generation == id {
            self.data = nil
            self.loading = false
            self.error = issue
          }
          options.onError?(issue)
        }
        return nil
      }
    }
    current = task
    return task
  }
  public func settle() async { _ = await current?.value }
  private func clear() {
    guard mounted else { return }
    generation = UUID()
    current = nil
    data = nil
    loading = false
    error = nil
  }
  fileprivate func disconnect() {
    clear()
    mounted = false
  }
}

extension FrameworkHooks {
  public func useHttpClient(authenticated: Bool = false) async throws -> FrameworkHTTPClient {
    guard mounted else { throw CancellationError() }
    if let cached = httpClients[authenticated] { return cached }
    let provider = try await service(APIClient.bond, name: authenticated ? "session" : nil)
    let baseURL = await (provider as? NativeAxiosTransport)?.client.baseURL
    guard mounted else { throw CancellationError() }
    if let cached = httpClients[authenticated] { return cached }
    let client =
      (provider as? FrameworkHTTPClient) ?? FrameworkHTTPClient(provider, baseURL: baseURL)
    httpClients[authenticated] = client
    return client
  }
  public func useHttp(
    _ method: String, _ url: String, _ options: FrameworkHTTPOptions = .init(),
    authenticated: Bool = false
  ) async throws -> FrameworkHTTPResource {
    let client = try await useHttpClient(authenticated: authenticated)
    let resource = FrameworkHTTPResource(client, method, url, options)
    try await own { resource.disconnect() }
    if options.immediate { resource.start() }
    return resource
  }
  public func useGet(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws
    -> FrameworkHTTPResource
  { try await useHttp("GET", url, options) }
  public func usePost(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws
    -> FrameworkHTTPResource
  { try await useHttp("POST", url, options) }
  public func usePut(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws
    -> FrameworkHTTPResource
  { try await useHttp("PUT", url, options) }
  public func usePatch(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws
    -> FrameworkHTTPResource
  { try await useHttp("PATCH", url, options) }
  public func useDelete(_ url: String, _ options: FrameworkHTTPOptions = .init()) async throws
    -> FrameworkHTTPResource
  { try await useHttp("DELETE", url, options) }
}
