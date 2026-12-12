import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Value-typed documents preserve non-indexed data, including nested fields and nulls.
public struct MiniSearchIndex: Sendable {
  public typealias Document = [String: SocketValue]
  public struct Hit: Identifiable, Sendable {
    public let id: String
    public let document: Document
    public let score: Double
    public let terms, fields: [String]
  }
  public enum Combine: Sendable { case and, or }
  public enum Failure: Error, Equatable {
    case missingID
    case duplicate(String)
  }
  public struct Options: Sendable {
    public let fields: [String]
    public let idField: String
    public let filterFields: Set<String>
    public let boost: [String: Double]
    public let prefix: Bool
    public let fuzzy: Double
    public let combine: Combine
    public let extract: @Sendable (Document, String) -> String
    public init(
      fields: [String], idField: String = "id", filterFields: Set<String>? = nil,
      boost: [String: Double] = [:], prefix: Bool = true, fuzzy: Double = 0.2,
      combine: Combine = .and,
      extract: @escaping @Sendable (Document, String) -> String = MiniSearchIndex.extract
    ) {
      self.fields = fields
      self.idField = idField
      self.filterFields = filterFields ?? Set(fields)
      self.boost = boost
      self.prefix = prefix
      self.fuzzy = fuzzy
      self.combine = combine
      self.extract = extract
    }
  }
  private struct Row: Sendable {
    let doc: Document
    let strings: [String: String]
    let lengths: [String: Int]
  }
  private struct Term: Hashable, Sendable {
    let word, field: String
  }
  public let options: Options
  public let name = "minisearch"
  private var ids: [String] = []
  private var rows: [String: Row] = [:]
  private var index: [Term: [String: Int]] = [:]
  private var lengths: [String: Int] = [:]
  public var size: Int { rows.count }
  public init(_ documents: [Document] = [], options: Options) throws {
    self.options = options
    for document in documents { try add(document) }
  }
  private static func stringify(_ value: SocketValue) -> String {
    switch value {
    case .string(let s): s
    case .integer(let n): String(n)
    case .number(let n): Int64(exactly: n).map(String.init) ?? String(n)
    case .bool(let b): String(b)
    case .null: ""
    case .object: "[object Object]"
    case .array(let array): array.map(stringify).joined(separator: " ")
    }
  }
  public static func extract(_ document: Document, _ field: String) -> String {
    stringify(document[field] ?? .null)
  }
  private static func tokens(_ text: String) -> [String] {
    text.split { $0.isWhitespace || $0.isPunctuation }.map { $0.lowercased() }
  }
  private func identity(_ document: Document) throws -> String {
    guard let value = document[options.idField], value != .null else { throw Failure.missingID }
    return Self.stringify(value)
  }
  public mutating func add(_ document: Document) throws {
    let id = try identity(document)
    guard rows[id] == nil else { throw Failure.duplicate(id) }
    ids.append(id)
    var strings: [String: String] = [:]
    var counts: [String: Int] = [:]
    for field in options.fields {
      let text = options.extract(document, field)
      strings[field] = text.lowercased()
      let words = Self.tokens(text)
      let length = Set(words).count
      counts[field] = length
      lengths[field, default: 0] += length
      for word in words { index[Term(word: word, field: field), default: [:]][id, default: 0] += 1 }
    }
    rows[id] = Row(doc: document, strings: strings, lengths: counts)
  }
  public mutating func remove(_ id: String) {
    guard let row = rows.removeValue(forKey: id) else { return }
    ids.removeAll { $0 == id }
    for (field, text) in row.strings {
      lengths[field, default: 0] -= row.lengths[field] ?? 0
      for word in Set(Self.tokens(text)) {
        let term = Term(word: word, field: field)
        index[term]?[id] = nil
        if index[term]?.isEmpty == true { index[term] = nil }
      }
    }
  }
  public mutating func replace(_ document: Document) throws {
    remove(try identity(document))
    try add(document)
  }
  private static func distance(_ a: String, _ b: String, within limit: Int) -> Int? {
    let target = Array(b.utf16)
    guard limit > 0, abs(a.utf16.count - target.count) <= limit else { return nil }
    var costs = Array(0...target.count)
    for (i, c) in a.utf16.enumerated() {
      var next = [i + 1]
      for (j, d) in target.enumerated() {
        next.append(min(next[j] + 1, costs[j + 1] + 1, costs[j] + (c == d ? 0 : 1)))
      }
      if next.min() ?? 0 > limit { return nil }
      costs = next
    }
    guard let last = costs.last, last <= limit else { return nil }
    return last
  }
  private func weight(_ word: String, for query: String, prefix: Bool) -> Double? {
    if word == query { return 1 }
    let length = Double(word.utf16.count)
    let needle = Double(query.utf16.count)
    if prefix, word.hasPrefix(query) { return 0.375 * length / (length + 0.3 * (length - needle)) }
    let fuzzy = options.fuzzy
    guard fuzzy.isFinite, fuzzy > 0 else { return nil }
    let threshold =
      fuzzy < 1 ? Int(min(6, (needle * fuzzy).rounded())) : Int(min(fuzzy, max(needle, length)))
    guard let edit = Self.distance(word, query, within: threshold) else { return nil }
    return 0.45 * length / (length + Double(edit))
  }
  private func passes(_ query: SearchQuery, _ row: Row) -> Bool {
    for filter in query.filters {
      let candidates: [SocketValue]
      switch row.doc[filter.field] {
      case .array(let values): candidates = values
      case .some(let value): candidates = [value]
      case .none: candidates = []
      }
      if !filter.matches(candidates.filter { $0 != .null }.map(Self.stringify)) { return false }
    }
    for phrase in query.phrases
    where !row.strings.values.contains(where: { $0.contains(phrase.lowercased()) }) { return false }
    for text in row.strings.values
    where SearchQuery.highlight(text, terms: query.exclude).contains(where: { $0.hit }) {
      return false
    }
    return true
  }
  private struct Score {
    var points = 0.0
    var terms: [String] = []
    var queries: Set<String> = []
    var fields: Set<String> = []
  }
  public func search(_ text: String) -> [Hit] {
    search(SearchQuery(text, filterFields: options.filterFields))
  }
  public func search(_ query: SearchQuery) -> [Hit] { rank(query, suggesting: false) }
  private func rank(_ query: SearchQuery, suggesting: Bool) -> [Hit] {
    let words = Self.tokens(query.text)
    let phrase = query.text.lowercased().split(whereSeparator: \.isWhitespace).joined(
      separator: " ")
    guard !rows.isEmpty, phrase.isEmpty || !words.isEmpty else { return [] }
    var scores: [String: Score] = [:]
    for needle in words {
      let matches = index.keys.compactMap { term -> (Term, Double)? in
        weight(term.word, for: needle, prefix: suggesting || options.prefix).map { (term, $0) }
      }.sorted { lhs, rhs in
        if lhs.1 != rhs.1 { return lhs.1 > rhs.1 }
        if lhs.0.word != rhs.0.word { return lhs.0.word < rhs.0.word }
        return lhs.0.field < rhs.0.field
      }
      for (term, weight) in matches {
        guard let postings = index[term], let total = lengths[term.field], total > 0 else {
          continue
        }
        let average = Double(total) / Double(size)
        let idf = log(1 + (Double(size - postings.count) + 0.5) / (Double(postings.count) + 0.5))
        for (id, count) in postings {
          guard let length = rows[id]?.lengths[term.field] else { continue }
          let tf = Double(count)
          // BM25+ with MiniSearch 7's default k, b and delta.
          let score = idf * (0.5 + tf * 2.2 / (tf + 1.2 * (0.3 + 0.7 * Double(length) / average)))
          var item = scores[id] ?? Score()
          item.points += weight * score * (suggesting ? 1 : (options.boost[term.field] ?? 1))
          item.queries.insert(needle)
          item.fields.insert(term.field)
          if !item.terms.contains(term.word) { item.terms.append(term.word) }
          scores[id] = item
        }
      }
    }
    let passing = ids.filter { id in
      guard let row = rows[id], words.isEmpty || scores[id] != nil else { return false }
      return passes(query, row)
    }
    let threshold: Int
    if words.isEmpty {
      threshold = 0
    } else if !suggesting && options.combine == .or {
      threshold = 1
    } else if suggesting
      || passing.contains(where: { scores[$0]?.queries.count == Set(words).count })
    {
      threshold = Set(words).count
    } else {
      threshold = (words.count + 1) / 2
    }
    var hits: [Hit] = []
    for id in passing {
      let score = scores[id] ?? Score()
      guard let row = rows[id], score.queries.count >= threshold else { continue }
      let bonus =
        !suggesting && phrase.contains(" ")
        && row.strings.values.contains(where: { $0.contains(phrase) })
      let points = score.points * Double(score.terms.count) * (bonus ? 2.5 : 1)
      hits.append(
        .init(
          id: id, document: row.doc, score: points, terms: score.terms,
          fields: score.fields.sorted()))
    }
    hits.sort { $0.score > $1.score }
    return Array(hits.prefix(max(0, query.limit ?? hits.count)))
  }
  public func suggest(_ prefix: String, limit: Int = 5) -> [String] {
    guard !Self.tokens(prefix).isEmpty else { return [] }
    var query = SearchQuery("")
    query.text = prefix
    var sums: [String: (Double, Int)] = [:]
    var keys: [String] = []
    for hit in rank(query, suggesting: true) {
      let key = hit.terms.joined(separator: " ")
      let (score, count) = sums[key] ?? (0, 0)
      if count == 0 { keys.append(key) }
      sums[key] = (score + hit.score, count + 1)
    }
    func average(_ key: String) -> Double {
      guard let (score, n) = sums[key] else { return 0 }
      return score / Double(n)
    }
    return Array(keys.sorted { average($0) > average($1) }.prefix(max(0, limit)))
  }
}

// MARK: - Detached diagnostic payloads

/// Metadata can come from applications or an SDK hook. Scrub it again after hooks,
/// before either serializing or exposing it to an observer.
public enum IntegrationPrivacy {
  public static let replacement = "[REDACTED]"
  public static func sensitive(_ key: String) -> Bool {
    let value = (key.removingPercentEncoding ?? key)
    let compact = value.lowercased().filter { $0.isLetter || $0.isNumber }
    if ["errorkey", "i18nkey", "errorcode", "i18ncode", "statuscode"].contains(compact) {
      return false
    }
    if [
      "accesstoken", "refreshtoken", "idtoken", "clientsecret", "apikey", "authorization",
      "proxyauthorization", "cookie", "setcookie", "setcookie2",
    ].contains(compact) {
      return true
    }
    let parts = value.replacing(/([a-z0-9])([A-Z])/) { String($0.1) + " " + String($0.2) }
      .replacing(/([A-Z]+)([A-Z][a-z])/) { String($0.1) + " " + String($0.2) }.lowercased().split {
        !$0.isNumber && !$0.isLetter
      }
    return parts.contains {
      [
        "token", "auth", "session", "secret", "password", "passwd", "key", "code", "signature",
        "sig", "jwt", "bearer", "credential", "authorization", "cookie",
      ].contains($0)
    }
  }
  public static func text(_ input: String, authority: Bool = false) -> String {
    if input.first == "{" || input.first == "[",
      let root = try? JSONDecoder().decode(SocketValue.self, from: Data(input.utf8)),
      let safe = try? JSONEncoder().encode(snapshot(root))
    {
      return String(decoding: safe, as: UTF8.self)
    }
    var output = input.replacing(/(\/\/)[^\s\/?#@]+@/) { String($0.1) + replacement + "@" }
    if let parts = output.wholeMatch(of: /(\s*)([^\s@\/]+)@([^\s@]+?)(\s*)/),
      authority || parts.2.contains(":")
    {
      output = String(parts.1) + replacement + "@" + String(parts.3) + String(parts.4)
    }
    output = output.replacing(/(^|[?&#;])([^?&#;=\s]+)=([^&#;\s]*)/) { part in
      let key = String(part.2)
      let value = String(part.3)
      let decoded = value.removingPercentEncoding ?? value
      let hidden =
        sensitive(key) || (decoded != value && decoded.contains(where: { "?#@=".contains($0) }))
      return String(part.1) + key + "=" + (hidden ? replacement : value)
    }
    output = output.replacing(/(?i)\b(Bearer|Basic)\s+[^\s,;]+/) {
      String($0.1) + " " + replacement
    }
    if output != input { return output }
    if output.contains("%"), let raw = output.removingPercentEncoding, raw != output,
      raw.firstMatch(
        of: /(?i)(?:token|secret|password|signature|session|code|api_key)=|\/\/[^\s\/?#@]+@/) != nil
    {
      return replacement
    }
    return output
  }
  public static func snapshot(_ value: SocketValue) -> SocketValue {
    switch value {
    case .array(let array): return .array(array.map(snapshot))
    case .object(let fields): return .object(properties(fields))
    case .string(let value): return .string(text(value))
    default: return value
    }
  }
  public static func properties(_ fields: [String: SocketValue]) -> [String: SocketValue] {
    var result: [String: SocketValue] = [:]
    for (key, value) in fields {
      let authority = [
        "$referring_domain", "$initial_referring_domain", "$session_entry_referring_domain",
      ].contains(key)
      if authority, case .string(let domain) = value {
        result[key] = .string(text(domain, authority: true))
      } else if sensitive(key)
        && ![
          "$group_key", "$session_id", "$session_entry_url", "$session_entry_pathname",
          "$session_entry_referrer",
        ].contains(key)
      {
        result[key] = .string(replacement)
      } else {
        result[key] = snapshot(value)
      }
    }
    return result
  }
}

private final class IntegrationRedirectGuard: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) { completionHandler(nil) }
}

/// API-scoped transport. No implicit OS credential store, shared cookies, redirects
/// or cross-origin forwarding of auth state. Each attempt resolves the latest token.
public actor AxiosHTTPClient {
  public enum Method: String, Sendable {
    case get = "GET"
    case head = "HEAD"
    case put = "PUT"
    case patch = "PATCH"
    case post = "POST"
    case delete = "DELETE"
    case options = "OPTIONS"
  }
  public struct Retry: Sendable {
    public var maxRetries: Int
    public var baseDelayMs, maxDelayMs: Int
    public var statuses: Set<Int>
    public init(
      maxRetries: Int = 2, baseDelayMs: Int = 300, maxDelayMs: Int = 5000,
      statuses: Set<Int> = [502, 503, 504]
    ) {
      self.maxRetries = maxRetries
      self.baseDelayMs = baseDelayMs
      self.maxDelayMs = maxDelayMs
      self.statuses = statuses
    }
    public static let disabled = Retry(maxRetries: 0)
    public func delay(
      after: String?, attempt: Int, now: Date = Date(), random: Double = Double.random(in: 0...1)
    ) -> Duration {
      let cap = Double(max(0, maxDelayMs))
      if let value = after?.trimmingCharacters(in: .whitespacesAndNewlines) {
        if let seconds = UInt64(value) { return .milliseconds(min(cap, Double(seconds) * 1000)) }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss z"
        if let date = formatter.date(from: value) {
          return .milliseconds(min(cap, max(0, date.timeIntervalSince(now) * 1000)))
        }
      }
      let base = Double(max(0, baseDelayMs))
      return .milliseconds(min(cap, max(base / 2, random * base * exp2(Double(attempt)))))
    }
  }
  public struct Request: Sendable {
    public var method: Method
    public var url: String
    public var headers: [String: String]
    public var params: [URLQueryItem]
    public var body: Data?
    public var timeout: TimeInterval?
    public var withCredentials, keepalive: Bool?
    public var skipAuthGate: Bool
    public var retry: Retry?
    public init(
      _ method: Method, _ url: String, headers: [String: String] = [:], params: [URLQueryItem] = [],
      body: Data? = nil, timeout: TimeInterval? = nil, withCredentials: Bool? = nil,
      keepalive: Bool? = nil, skipAuthGate: Bool = false, retry: Retry? = nil
    ) {
      self.method = method
      self.url = url
      self.headers = headers
      self.params = params
      self.body = body
      self.timeout = timeout
      self.withCredentials = withCredentials
      self.keepalive = keepalive
      self.skipAuthGate = skipAuthGate
      self.retry = retry
    }
  }
  public struct Response: Sendable {
    public let status: Int
    public var headers: [String: String]
    public var data: Data
    public init(_ status: Int, headers: [String: String] = [:], data: Data = Data()) {
      self.status = status
      self.headers = headers
      self.data = data
    }
    public func header(_ name: String) -> String? {
      headers.first { $0.key.lowercased() == name.lowercased() }?.value
    }
    public func decode<Value: Decodable>(_ type: Value.Type) throws -> Value {
      try JSONDecoder().decode(Value.self, from: data)
    }
  }
  public struct AuthEvent: Sendable, Equatable {
    public let method: Method
    public let url: String
    public let sentCredentials: Bool
  }
  public struct Failure: Error, Equatable, Sendable {
    public let status: Int
    public let event: AuthEvent
    public let body: SocketValue?
    public let aborted: Bool
    public let network: URLError.Code?
  }
  public enum ConfigurationError: Error { case invalidURL, invalidHeaders }
  public typealias Transport = @Sendable (URLRequest, Bool) async throws -> Response
  public typealias Gate = @Sendable (Request) async throws -> Void
  public typealias Before = @Sendable (Request) async throws -> Request
  public typealias After = @Sendable (Response) async throws -> Response
  public typealias Recover = @Sendable (Failure) async throws -> Response?
  public typealias Listener = @Sendable (AuthEvent) async -> Void
  public let baseURL: URL
  private let timeout: TimeInterval
  private let credentials: Bool
  private let scheme: String
  private let retry: Retry
  private let sleep: @Sendable (Duration) async throws -> Void
  private let send: Transport
  private var defaults: [String: String]
  private var gate: Gate?
  private var token: String?
  private var resolver: (@Sendable () async -> String?)?
  private var before: [(UUID, Before)] = []
  private var after: [(UUID, After)] = []
  private var errors: [(UUID, Recover)] = []
  private var listeners: [(UUID, Listener)] = []
  public private(set) var keepaliveBytes = 0

  public init(
    baseURL: URL, headers: [String: String] = [:], timeout: TimeInterval = 30,
    withCredentials: Bool = false, authScheme: String = "Bearer", retry: Retry = .init(),
    gate: Gate? = nil,
    sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
    transport: Transport? = nil
  ) throws {
    guard let scheme = baseURL.scheme?.lowercased(), ["https", "http"].contains(scheme),
      baseURL.host?.isEmpty == false, baseURL.user == nil, baseURL.password == nil,
      baseURL.query == nil, baseURL.fragment == nil
    else { throw ConfigurationError.invalidURL }
    self.baseURL = baseURL
    self.timeout = timeout
    self.credentials = withCredentials
    self.scheme = authScheme
    self.retry = retry
    self.gate = gate
    self.sleep = sleep
    defaults = Self.normalized(headers)
    if let transport {
      send = transport
    } else {
      let config = URLSessionConfiguration.ephemeral
      config.urlCache = nil
      config.urlCredentialStorage = nil
      let session = URLSession(
        configuration: config, delegate: IntegrationRedirectGuard(), delegateQueue: nil)
      send = { request, _ in
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        var headers: [String: String] = [:]
        for (key, value) in http.allHeaderFields {
          if let key = key as? String { headers[key] = String(describing: value) }
        }
        return Response(http.statusCode, headers: headers, data: data)
      }
    }
  }
  private static func normalized(_ headers: [String: String]) -> [String: String] {
    Dictionary(
      headers.map { ($0.key.lowercased(), $0.value) }, uniquingKeysWith: { _, last in last })
  }
  public func replaceDefaultHeaders(_ fields: [String: String]) {
    defaults = Self.normalized(fields)
  }
  public func setDefaultHeader(_ name: String, _ value: String?) {
    defaults[name.lowercased()] = value
  }
  public func setAuthToken(_ token: String?) {
    self.token = token

  }
  public func setAuthTokenResolver(_ resolver: (@Sendable () async -> String?)?) {
    self.resolver = resolver
  }
  public func getAuthToken() async -> String? {
    if let resolver { return await resolver() }
    return token
  }
  public func setAuthGate(_ gate: Gate?) { self.gate = gate }
  @discardableResult public func onRequest(_ handler: @escaping Before) -> UUID {
    let id = UUID()
    before.append((id, handler))
    return id
  }
  @discardableResult public func onResponse(_ handler: @escaping After) -> UUID {
    let id = UUID()
    after.append((id, handler))
    return id
  }
  @discardableResult public func onError(_ handler: @escaping Recover) -> UUID {
    let id = UUID()
    errors.append((id, handler))
    return id
  }
  @discardableResult public func onAuthError(_ handler: @escaping Listener) -> UUID {
    let id = UUID()
    listeners.append((id, handler))
    return id
  }
  public func remove(_ id: UUID) {
    before.removeAll { $0.0 == id }
    after.removeAll { $0.0 == id }
    errors.removeAll { $0.0 == id }
    listeners.removeAll { $0.0 == id }
  }

  private func resolve(_ request: Request) throws -> URL {
    let raw = request.url
    guard !raw.contains("\\"),
      !raw.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
    else { throw ConfigurationError.invalidURL }
    let base = baseURL.absoluteString.replacing(/\/+$/, with: "")
    let path = baseURL.path().replacing(/\/+$/, with: "")
    let text: String
    if URLComponents(string: raw)?.scheme != nil || raw.hasPrefix("//") {
      text = raw
    } else if !path.isEmpty,
      raw == path || ["/", "?", "#"].contains(where: { raw.hasPrefix(path + $0) })
    {
      text = raw
    } else {
      text = base + "/" + raw.drop(while: { $0 == "/" })
    }
    guard MoleculeUtilities.isInternalURL(text, origin: baseURL),
      let resolved = MoleculeUtilities.webURL(text, relativeTo: baseURL),
      var parts = URLComponents(url: resolved, resolvingAgainstBaseURL: true)
    else { throw ConfigurationError.invalidURL }
    if !request.params.isEmpty {
      let extra = MoleculeUtilities.toQueryString(request.params)
      if !extra.isEmpty {
        let existing = parts.percentEncodedQuery ?? ""
        parts.percentEncodedQuery = (existing.isEmpty ? "" : existing + "&") + extra.dropFirst()
      }
    }
    guard let result = parts.url else { throw ConfigurationError.invalidURL }
    return result
  }
  private func prepare(_ original: Request) async throws -> (Request, URLRequest) {
    var req = original
    req.headers = Self.normalized(req.headers)
    req.timeout = req.timeout ?? timeout
    req.withCredentials = req.withCredentials ?? credentials
    if !req.skipAuthGate { try await gate?(req) }
    let resolved = await getAuthToken()
    var headers = defaults
    if headers["authorization"] == nil {
      headers["authorization"] = resolved.flatMap { $0.isEmpty ? nil : scheme + " " + $0 }
    }
    req.headers = headers.merging(req.headers) { _, next in next }
    for (_, handler) in before {
      let previous = req.headers
      req = try await handler(req)
      var headers = Self.normalized(req.headers)
      for (key, value) in req.headers where previous[key] != value {
        headers[key.lowercased()] = value
      }
      req.headers = headers
    }
    guard
      req.headers.allSatisfy({ key, value in
        key.wholeMatch(of: /[a-z0-9!#$%&'*+.^_|~-]+/) != nil && !value.contains("\n")
          && !value.contains("\r")
      })
    else { throw ConfigurationError.invalidHeaders }
    let url = try resolve(req)
    var wire = URLRequest(
      url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: req.timeout ?? timeout)
    wire.httpMethod = req.method.rawValue
    wire.httpBody = req.body
    wire.httpShouldHandleCookies = req.withCredentials == true
    for (key, value) in req.headers { wire.setValue(value, forHTTPHeaderField: key) }
    return (req, wire)
  }
  private func attempt(_ request: Request, _ wire: URLRequest) async throws -> Response {
    let bytes = request.body?.count ?? 0
    let eligible =
      ![Method.get, .head, .options].contains(request.method) && bytes <= 8192
      && keepaliveBytes + bytes <= 49152
    let held = request.keepalive ?? eligible
    if held { keepaliveBytes += bytes }
    defer { if held { keepaliveBytes -= bytes } }
    return try await send(wire, held)
  }
  public func request(_ original: Request) async throws -> Response {
    var count = 0
    while true {
      try Task.checkCancellation()
      let (req, wire) = try await prepare(original)
      try Task.checkCancellation()
      var response: Response?
      var network: URLError.Code?
      do { response = try await attempt(req, wire) } catch is CancellationError {
        network = .cancelled
      } catch { network = (error as? URLError)?.code ?? .unknown }
      if var success = response, (200..<300).contains(success.status) {
        for (_, handler) in after { success = try await handler(success) }
        return success
      }
      let event = AuthEvent(
        method: req.method, url: IntegrationPrivacy.text(req.url),
        sentCredentials: req.withCredentials == true
          || req.headers["authorization"]?.isEmpty == false
          || req.headers["cookie"]?.isEmpty == false)
      if response?.status == 401 { for (_, listener) in listeners { await listener(event) } }
      let failure = Failure(
        status: response?.status ?? 0, event: event,
        body: response.flatMap { try? $0.decode(SocketValue.self) }.map(
          IntegrationPrivacy.snapshot), aborted: network == .cancelled || Task.isCancelled,
        network: network)
      for (_, handler) in errors {
        if let recovered = try? await handler(failure) { return recovered }
      }
      let policy = req.retry ?? retry
      let idempotent =
        ![Method.post, .patch].contains(req.method)
        || req.headers["idempotency-key"]?.isEmpty == false
      let transient =
        network.map {
          [
            URLError.Code.timedOut, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost,
            .notConnectedToInternet,
          ].contains($0)
        } ?? policy.statuses.contains(failure.status)
      guard !failure.aborted, idempotent, count < policy.maxRetries, transient else {
        throw failure
      }
      try await sleep(policy.delay(after: response?.header("retry-after"), attempt: count))
      count += 1
    }
  }
  public func get(_ url: String) async throws -> Response { try await request(.init(.get, url)) }
  public func delete(_ url: String) async throws -> Response {
    try await request(.init(.delete, url))
  }
  public func post(_ url: String, body: Data?) async throws -> Response {
    try await request(.init(.post, url, body: body))
  }
  public func put(_ url: String, body: Data?) async throws -> Response {
    try await request(.init(.put, url, body: body))
  }
  public func patch(_ url: String, body: Data?) async throws -> Response {
    try await request(.init(.patch, url, body: body))
  }
}

// MARK: - Vendor-native ingestion

public protocol IngestionAnalytics: Analytics {
  var pipeline: AnalyticsIngestion { get }
}
extension IngestionAnalytics {
  public func consent(_ allow: Bool) async { await pipeline.consent(allow) }
  public func identify(_ id: String?) async {
    guard let id else {
      await pipeline.reset()
      return
    }
    await pipeline.identify(id, email: nil, name: nil, traits: [:])
  }
  public func identify(
    _ id: String, email: String?, name: String?, traits: [String: SocketValue] = [:]
  ) async {
    await pipeline.identify(id, email: email, name: name, traits: traits)
  }
  public func track(_ name: String, properties: [String: String] = [:]) async {
    var fields = properties
    if name == "page_view" {
      let title = fields.removeValue(forKey: "name")
      let category = fields.removeValue(forKey: "category")
      let url = fields.removeValue(forKey: "url")
      let path = fields.removeValue(forKey: "path")
      let referrer = fields.removeValue(forKey: "referrer")
      await page(
        name: title, url: url, path: path, category: category, referrer: referrer,
        properties: fields.mapValues(SocketValue.string))
    } else {
      await capture(name, properties: properties.mapValues(SocketValue.string))
    }
  }
  public func capture(
    _ name: String, properties: [String: SocketValue] = [:], timestamp: Date? = nil
  ) async {
    await pipeline.capture(name, properties: properties, timestamp: timestamp)
  }
  public func page(
    name: String?, url: String?, path: String?, category: String? = nil, referrer: String? = nil,
    properties: [String: SocketValue] = [:]
  ) async {
    let mix = pipeline.vendor == .mixpanel
    var fields: [String: SocketValue] = [:]
    fields["page_name"] = name.map(SocketValue.string)
    fields["page_category"] = category.map(SocketValue.string)
    fields[mix ? "page_url" : "$current_url"] = url.map(SocketValue.string)
    fields[mix ? "page_path" : "$pathname"] = path.map(SocketValue.string)
    fields[mix ? "page_referrer" : "$referrer"] = referrer.map(SocketValue.string)
    await capture(
      mix ? "Page View" : "$pageview", properties: fields.merging(properties) { _, new in new })
  }
  public func group(_ id: String, traits: [String: SocketValue]? = nil) async {
    await pipeline.group(id, traits: traits)
  }
  public func reset() async { await pipeline.reset() }
  public func flush() async { await pipeline.flush() }
}

/// Vendor credentials are added only at the wire boundary. A failed send keeps
/// its place in a bounded queue. Identity resets discard queued personal data.
public actor AnalyticsIngestion {
  public enum Vendor: Sendable { case mixpanel, posthog }
  public struct Event: Equatable, Sendable {
    public var name: String
    public var properties: [String: SocketValue]
    public let timestamp: Date?
  }
  public typealias Hook = @Sendable (Event) -> Event?
  public typealias Transport = AxiosHTTPClient.Transport
  public enum ConfigurationFailure: Error { case insecureEndpoint }
  private struct Pending {
    let id: UUID
    let path: String
    let data: Data
  }
  public let vendor: Vendor
  public let configured: Bool
  public private(set) var consented = false
  public private(set) var dropped = 0
  public private(set) var failed = false
  public var queued: Int { pending.count }
  private let client: AxiosHTTPClient
  private let project: String
  private let hooks: [Hook]
  private let observer: (@Sendable (Event) -> Void)?
  private let threshold: Int
  private var anonymous = UUID().uuidString.lowercased()
  private var user: String?
  private var company: String?
  private var distinct: String { user ?? anonymous }
  private var pending: [Pending] = []
  private var draining = false
  private var active: Task<AxiosHTTPClient.Response, Error>?
  fileprivate init(
    _ vendor: Vendor, project: String, host: URL, flushAt: Int, hooks: [Hook],
    observer: (@Sendable (Event) -> Void)?, transport: Transport?
  ) throws {
    guard host.scheme?.lowercased() == "https" else { throw ConfigurationFailure.insecureEndpoint }
    self.vendor = vendor
    self.project = project
    self.hooks = hooks
    self.observer = observer
    configured = !project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    threshold = min(256, max(1, flushAt))
    client = try AxiosHTTPClient(baseURL: host, retry: .disabled, transport: transport)
  }
  public func consent(_ allow: Bool) {
    consented = allow && configured
    if !consented { reset() }
  }
  public func reset() {
    active?.cancel()
    pending = []
    user = nil
    company = nil
    failed = false
    anonymous = UUID().uuidString.lowercased()
  }
  private func prepare(_ name: String, _ properties: [String: SocketValue], timestamp: Date? = nil)
    -> Event?
  {
    guard consented else { return nil }
    var event = Event(name: name, properties: properties, timestamp: timestamp)
    func scrub(_ event: Event) -> Event {
      Event(
        name: IntegrationPrivacy.text(event.name),
        properties: IntegrationPrivacy.properties(event.properties), timestamp: event.timestamp)
    }
    event = scrub(event)
    for hook in hooks {
      guard let next = hook(event) else { return nil }
      event = scrub(next)
    }
    observer?(event)
    return event
  }
  private func queue(_ path: String, _ payload: [String: SocketValue]) {
    let wire: SocketValue = vendor == .mixpanel ? .array([.object(payload)]) : .object(payload)
    guard let data = try? JSONEncoder().encode(wire), pending.count < 256 else {
      dropped += 1
      return
    }
    pending.append(Pending(id: UUID(), path: path, data: data))
  }
  private func event(_ event: Event) {
    var fields = event.properties
    fields["distinct_id"] = .string(distinct)
    if vendor == .mixpanel {
      fields["token"] = .string(project)
      if let company { fields["company"] = .array([.string(company)]) }
      if let timestamp = event.timestamp {
        fields["time"] = .number(timestamp.timeIntervalSince1970)
      }
      queue("/track", ["event": .string(event.name), "properties": .object(fields)])
    } else {
      if let company { fields["$groups"] = .object(["company": .string(company)]) }
      var payload: [String: SocketValue] = [
        "api_key": .string(project), "event": .string(event.name), "distinct_id": .string(distinct),
        "properties": .object(fields),
      ]
      if let time = event.timestamp {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        formatter.timeZone = .gmt
        payload["timestamp"] = .string(formatter.string(from: time))
      }
      queue("/capture/", payload)
    }
  }
  public func capture(_ name: String, properties: [String: SocketValue], timestamp: Date?) async {
    guard let safe = prepare(name, properties, timestamp: timestamp) else { return }
    event(safe)
    if pending.count >= threshold { await flush() }
  }
  public func identify(_ id: String, email: String?, name: String?, traits: [String: SocketValue])
    async
  {
    guard consented, !id.isEmpty else { return }
    let mix = vendor == .mixpanel
    var fields: [String: SocketValue] = [:]
    fields[mix ? "$email" : "email"] = email.map(SocketValue.string)
    fields[mix ? "$name" : "name"] = name.map(SocketValue.string)
    let person = fields.merging(traits) { _, next in next }
    guard let safe = prepare("$identify", person) else { return }
    let safeID = IntegrationPrivacy.text(id)
    if let user, user != safeID { reset() }
    let first = user == nil
    user = safeID
    if mix {
      if first {
        event(
          Event(
            name: "$identify",
            properties: [
              "$anon_distinct_id": .string(anonymous), "$identified_id": .string(safeID),
            ], timestamp: nil))
      }
      queue(
        "/engage",
        [
          "$token": .string(project), "$distinct_id": .string(safeID),
          "$set": .object(safe.properties),
        ])
    } else {
      var properties: [String: SocketValue] = ["$set": .object(safe.properties)]
      if first { properties["$anon_distinct_id"] = .string(anonymous) }
      event(Event(name: "$identify", properties: properties, timestamp: nil))
    }
    if pending.count >= threshold { await flush() }
  }
  public func group(_ id: String, traits: [String: SocketValue]?) async {
    guard !id.isEmpty, let safe = prepare("$groupidentify", traits ?? [:]) else { return }
    let safeID = IntegrationPrivacy.text(id)
    company = safeID
    if vendor == .mixpanel {
      if user != nil {
        queue(
          "/engage",
          [
            "$token": .string(project), "$distinct_id": .string(distinct),
            "$set": .object(["company": .array([.string(safeID)])]),
          ])
      }
      if traits != nil {
        queue(
          "/groups",
          [
            "$token": .string(project), "$group_key": .string("company"),
            "$group_id": .string(safeID), "$set": .object(safe.properties),
          ])
      }
    } else {
      event(
        Event(
          name: "$groupidentify",
          properties: [
            "$group_type": .string("company"), "$group_key": .string(safeID),
            "$group_set": .object(safe.properties),
          ], timestamp: nil))
    }
    if pending.count >= threshold { await flush() }
  }
  public func flush() async {
    guard !draining, consented else { return }
    draining = true
    defer {
      draining = false
      active = nil
    }
    while consented, let item = pending.first {
      let task = Task { [client] in
        try await client.request(
          .init(.post, item.path, headers: ["Content-Type": "application/json"], body: item.data))
      }
      active = task
      do {
        let response = try await task.value
        guard pending.first?.id == item.id else { continue }
        if vendor == .mixpanel,
          String(decoding: response.data, as: UTF8.self).trimmingCharacters(
            in: .whitespacesAndNewlines) == "0"
        {
          failed = true
          return
        }
        failed = false
        pending.removeFirst()
      } catch {
        guard pending.first?.id == item.id else { continue }
        failed = true
        return
      }
    }
  }
}

public struct MixpanelAnalytics: IngestionAnalytics {
  public let pipeline: AnalyticsIngestion
  public init(
    token: String, host: URL = URL(string: "https://api.mixpanel.com")!, flushAt: Int = 1,
    hooks: [AnalyticsIngestion.Hook] = [],
    observer: (@Sendable (AnalyticsIngestion.Event) -> Void)? = nil,
    transport: AnalyticsIngestion.Transport? = nil
  ) throws {
    pipeline = try AnalyticsIngestion(
      .mixpanel, project: token, host: host, flushAt: flushAt, hooks: hooks, observer: observer,
      transport: transport)
  }
}

public struct PostHogAnalytics: IngestionAnalytics {
  public let pipeline: AnalyticsIngestion
  public init(
    apiKey: String, host: URL = URL(string: "https://us.i.posthog.com")!, flushAt: Int = 1,
    hooks: [AnalyticsIngestion.Hook] = [],
    observer: (@Sendable (AnalyticsIngestion.Event) -> Void)? = nil,
    transport: AnalyticsIngestion.Transport? = nil
  ) throws {
    pipeline = try AnalyticsIngestion(
      .posthog, project: apiKey, host: host, flushAt: flushAt, hooks: hooks, observer: observer,
      transport: transport)
  }
}

extension AxiosHTTPClient {
  /// QueryResource keeps its own identity and projection policy while every
  /// request goes through the same authentication and retry chain.
  public nonisolated func resourceHTTP() -> QueryResource.HTTP {
    { resource in
      let method: Method
      switch resource.method {
      case .get: method = .get
      case .post: method = .post
      case .put: method = .put
      case .patch: method = .patch
      case .delete: method = .delete
      }
      var params: [URLQueryItem] = []
      for key in resource.params.keys.sorted() {
        guard let value = resource.params[key], value != .null else { continue }
        let values: [SocketValue]
        if case .array(let array) = value { values = array } else { values = [value] }
        for part in values {
          let text: String
          if case .string(let raw) = part {
            text = raw
          } else {
            text = String(decoding: try JSONEncoder().encode(part), as: UTF8.self)
          }
          params.append(.init(name: key, value: text))
        }
      }
      let body = try resource.body.map { try JSONEncoder().encode($0) }
      let headers = body == nil ? [:] : ["Content-Type": "application/json"]
      do {
        let response = try await self.request(
          .init(method, resource.path, headers: headers, params: params, body: body))
        return response.data.isEmpty ? .null : try response.decode(SocketValue.self)
      } catch let failure as Failure where failure.status == 404 {
        throw QueryResource.Failure.http(404)
      }
    }
  }
}
