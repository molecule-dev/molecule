import Foundation
import MoleculeCore

public struct E2EViewport: Sendable, Codable, Equatable {
  public let width, height: Int
  public init(width: Int, height: Int) {
    self.width = width
    self.height = height
  }
}

public struct E2EOptions: Sendable, Codable {
  public var baseURL: URL?
  public var viewport: E2EViewport?
  public var timeout, navigationTimeout: Int
  public init(
    baseURL: URL? = nil, viewport: E2EViewport? = nil, timeout: Int = 10000,
    navigationTimeout: Int = 15000
  ) {
    self.baseURL = baseURL
    self.viewport = viewport
    self.timeout = max(1, timeout)
    self.navigationTimeout = max(1, navigationTimeout)
  }
}

public enum E2EFailure: Error, Equatable {
  case unsupported(String)
  case timeout(String)
  case strictMode(String, Int)
  case closed, invalidResponse, noPage
  case remote(String)
  case console([E2EConsoleEntry])
}

public protocol E2EProvider: Sendable {
  var name: String { get }
  func connect(_ options: E2EOptions) async throws -> E2EPage
}

public struct E2ERunner: Sendable {
  public static let provider = Bond<any E2EProvider>("e2e")
  public let name: String
  public let browserPath: String
  public let installed: Bool
  public let sandbox, fullyParallel: Bool
  public let workers, retries, maxFailures, timeout: Int
  private let environment: [String: String]

  public init(
    environment: [String: String] = ProcessInfo.processInfo.environment, sandbox: Bool? = nil,
    installed: Bool? = nil, processors: Int = ProcessInfo.processInfo.activeProcessorCount
  ) {
    self.environment = environment
    let sandbox = sandbox ?? FileManager.default.fileExists(atPath: "/etc/mol/app-root")
    self.sandbox = sandbox
    let configured =
      environment["MOL_E2E_PROVIDER"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let browserPath =
      environment["PLAYWRIGHT_BROWSERS_PATH"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let path =
      browserPath.isEmpty || browserPath == "0"
      ? NSHomeDirectory() + "/.cache/ms-playwright" : browserPath
    let hasBrowser =
      installed
      ?? ((try? FileManager.default.contentsOfDirectory(atPath: path))?.contains {
        $0.hasPrefix("chromium")
      } ?? false)
    self.browserPath = path
    self.installed = hasBrowser
    name = configured.isEmpty ? (sandbox && !hasBrowser ? "preview" : "playwright") : configured
    fullyParallel = name != "preview"
    workers = !fullyParallel ? 1 : sandbox ? min(max(1, processors), 2) : max(1, processors / 2)
    retries =
      !sandbox && !(environment["CI"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? 2 : 0
    maxFailures = sandbox ? 8 : 0
    timeout = sandbox ? 30000 : 60000
  }

  public struct DevServer: Sendable {
    public let directory: URL
    public let url: URL
    public let command = ["npm", "run", "dev"]
    public let timeout = 120000
    public let reuseExistingServer = true
  }
  public func servers(app: URL) -> [DevServer] {
    func hasDev(_ directory: URL) -> Bool {
      struct Manifest: Decodable { let scripts: [String: String] }
      guard let data = try? Data(contentsOf: directory.appendingPathComponent("package.json")),
        let manifest = try? JSONDecoder().decode(Manifest.self, from: data)
      else { return false }
      return !(manifest.scripts["dev"] ?? "").isEmpty
    }
    func empty(_ key: String) -> Bool {
      (environment[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    guard name != "preview", !sandbox, empty("APP_BASE"), hasDev(app) else { return [] }
    let api = app.deletingLastPathComponent().appendingPathComponent("api")
    var servers: [DevServer] = []
    if empty("VITE_API_URL"), hasDev(api),
      let url = URL(string: "http://localhost:\(environment["PORT"] ?? "4000")/health")
    {
      servers.append(.init(directory: api, url: url))
    }
    if let url = URL(string: "http://localhost:\(environment["VITE_PORT"] ?? "3000")") {
      servers.append(.init(directory: app, url: url))
    }
    return servers
  }
  /// Applies the same provider selection as the default fixture while preserving application overrides.
  public func bindDefault(in registry: BondRegistry) async throws -> any E2EProvider {
    if let current = await registry.getProvider(Self.provider) { return current }
    let choice: any E2EProvider
    if let custom = await registry.getProvider(Self.provider, name: name) {
      choice = custom
    } else {
      switch name {
      case "playwright":
        choice = try PlaywrightProvider(installIfMissing: true, environment: environment)
      case "preview": choice = PreviewProvider(environment: environment)
      default: throw E2EFailure.unsupported("No E2E provider named " + name)
      }
    }
    do { try await registry.register(Self.provider, choice) } catch BondRegistry.Failure.duplicate {
      return try await registry.require(Self.provider)
    }
    return choice
  }
  public func connect(in registry: BondRegistry, options: E2EOptions = .init()) async throws
    -> E2EPage
  {
    if let provider = await registry.getProvider(Self.provider) {
      return try await provider.connect(options)
    }
    return try await registry.require(Self.provider, name: name).connect(options)
  }
}

public struct E2EConsoleEntry: Equatable, Sendable {
  public let type, text: String
  public let location: String?
  public init(type: String, text: String, location: String? = nil) {
    self.type = type
    self.text = text
    self.location = location
  }
}

/// A duplex channel carrying one UTF-8 hub message per frame.
public protocol E2EChannel: Sendable {
  func send(_ frame: String) async throws
  func receive() async throws -> Data
  func close() async
}

private struct PreviewSocket: E2EChannel {
  let socket: any Realtime
  func send(_ frame: String) async throws { try await socket.send(frame) }
  func receive() async throws -> Data { try await socket.receive() }
  func close() async { await socket.close() }
}

public enum E2EEvent: Equatable, Sendable {
  case console(E2EConsoleEntry)
  case pageError(E2EConsoleEntry)
  case dialog(type: String, message: String, defaultValue: String)
  case close
}

public protocol E2ETransport: Sendable {
  var url: URL? { get async }
  func evaluate<Value: Decodable & Sendable>(_ source: String, as type: Value.Type, argument: Data?)
    async throws -> Value
  func navigate(_ destination: E2EPage.Navigation) async throws
  func viewport(_ size: E2EViewport) async throws -> E2EViewport
  func events() async -> AsyncStream<E2EEvent>
  func close() async
}

public actor E2EPage: E2ETransport {
  private var listeners: [UUID: AsyncStream<E2EEvent>.Continuation] = [:]
  public func events() -> AsyncStream<E2EEvent> {
    let id = UUID()
    let pair = AsyncStream<E2EEvent>.makeStream()
    if closed {
      pair.continuation.finish()
      return pair.stream
    }
    pair.continuation.onTermination = { [weak self] _ in Task { await self?.detach(id) } }
    listeners[id] = pair.continuation
    return pair.stream
  }
  private func detach(_ id: UUID) { listeners[id] = nil }
  private func record(_ entry: E2EConsoleEntry) {
    console.append(entry)
    for listener in listeners.values {
      listener.yield(entry.type == "pageerror" ? .pageError(entry) : .console(entry))
    }
  }

  public enum Navigation: Sendable {
    case goto(String)
    case reload, back, forward
  }
  public private(set) var url: URL?
  public private(set) var pageID: String?
  public private(set) var console: [E2EConsoleEntry] = []
  public private(set) var closed = false
  public private(set) var replayAttachment: URL?
  private var replayDirectory: URL?
  private var playwright = false
  fileprivate func recordReplay(in directory: URL?) {
    playwright = true
    replayDirectory = directory
  }
  func playwrightCommand<T: Decodable & Sendable>(
    _ operation: String, options: [String: SocketValue] = [:], as type: T.Type
  ) async throws -> T {
    guard playwright else {
      throw E2EFailure.unsupported(operation + " requires the Playwright provider")
    }
    let data = try JSONEncoder().encode(SocketValue.object(options))
    let arguments = try JSONSerialization.jsonObject(with: data)
    return try JSONDecoder().decode(
      type, from: await command(["op": operation, "options": arguments]))
  }
  /// Save once at teardown, including when a test body throws. Replay remains opt-in.
  fileprivate func finishReplay() async throws {
    guard !closed, let directory = replayDirectory else { return }
    replayDirectory = nil
    let events = try await evaluate(
      "() => { window.__molStopReplay?.(); return window.__rrwebEvents ?? [] }",
      as: [SocketValue].self)
    guard !events.isEmpty else { return }
    let file = directory.appendingPathComponent("rrweb-events.json")
    let manager = FileManager.default
    try manager.createDirectory(
      at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let temporary = directory.appendingPathComponent(UUID().uuidString)
    defer { try? manager.removeItem(at: temporary) }
    guard
      manager.createFile(
        atPath: temporary.path, contents: try JSONEncoder().encode(events),
        attributes: [.posixPermissions: 0o600])
    else { throw CocoaError(.fileWriteUnknown) }
    if manager.fileExists(atPath: file.path) {
      _ = try manager.replaceItemAt(file, withItemAt: temporary)
    } else {
      try manager.moveItem(at: temporary, to: file)
    }
    replayAttachment = file
  }
  private var pending: [String: CheckedContinuation<Data, Error>] = [:]
  private let channel: any E2EChannel
  private var options: E2EOptions
  public var actionTimeout: Int { options.timeout }
  public var navigationTimeout: Int { options.navigationTimeout }
  public func setDefaultTimeout(_ ms: Int) { options.timeout = max(1, ms) }
  public func setDefaultNavigationTimeout(_ ms: Int) { options.navigationTimeout = max(1, ms) }
  private var reader: Task<Void, Never>?
  private var requestedSize: E2EViewport?
  private var navigation = 0
  private var waitingForDocument = false
  private init(channel: any E2EChannel, options: E2EOptions) {
    self.channel = channel
    self.options = options
  }
  public static func attach(
    _ channel: any E2EChannel, options: E2EOptions = .init(), preferred: String? = nil,
    connectTimeout: Int? = nil, preferViewport: Bool = false
  ) async throws -> E2EPage {
    let page = E2EPage(channel: channel, options: options)
    do {
      try await page.start(preferred: preferred, timeout: connectTimeout ?? options.timeout)
      if let viewport = options.viewport {
        do { _ = try await page.viewport(viewport) } catch E2EFailure.unsupported
          where preferViewport
        {
          // A standalone preview tab cannot be resized.
        }
      }
      return page
    } catch {
      await page.close()
      throw error
    }
  }
  public struct Peer: Decodable, Sendable {
    public let id, href: String
    public let hidden: Bool
    public let lastSeen: Double
    public let title, base: String?
    public let framed: Bool?
    public let connectedAt: Double?
  }
  fileprivate static func listPeers(_ channel: any E2EChannel, timeout: Int) async throws -> [Peer]
  {
    let page = E2EPage(channel: channel, options: .init(timeout: timeout))
    await page.beginReading()
    do {
      let peers = try await page.pages()
      await page.close()
      return peers
    } catch {
      await page.close()
      throw error
    }
  }
  private func beginReading() {
    reader = Task { [weak self, channel] in
      do {
        while !Task.isCancelled {
          let data = try await channel.receive()
          guard let self else {
            await channel.close()
            return
          }
          await self.received(data)
        }
      } catch { await self?.close() }
    }
  }
  private func start(preferred: String?, timeout: Int) async throws {
    beginReading()
    try await selectPage(preferred: preferred, timeout: timeout)
  }
  public func pages(timeout: Int? = nil) async throws -> [Peer] {
    let data = try await request(["op": "list"], timeout: timeout ?? options.timeout)
    return try JSONDecoder().decode([Peer].self, from: data)
  }
  private func selectPage(preferred: String?, timeout: Int) async throws {
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(timeout))
    repeat {
      let peers = try await pages(timeout: timeout > 0 ? timeout : options.timeout)
      let selected =
        peers.first { $0.id == preferred }
        ?? peers.sorted {
          if $0.hidden != $1.hidden { return !$0.hidden }
          return $0.lastSeen > $1.lastSeen
        }.first
      if let selected {
        pageID = selected.id
        url = URL(string: selected.href)
        return
      }
      if timeout <= 0 { break }
      try await Task.sleep(for: .milliseconds(50))
    } while ContinuousClock.now < deadline
    throw E2EFailure.noPage
  }
  private struct PageDeparted: Error {}
  private var lastArrival: (id: String, href: String, time: ContinuousClock.Instant)?
  private func received(_ data: Data) {
    guard let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return
    }
    if message["event"] as? String == "launch-error" {
      let diagnostic = message["message"] as? String ?? "Could not launch Playwright"
      for item in pending.values { item.resume(throwing: E2EFailure.remote(diagnostic)) }
      pending.removeAll()
      return
    }
    let id = message["pageId"] as? String
    if let key = message["id"] as? String, let continuation = pending.removeValue(forKey: key) {
      if id == pageID, let href = message["href"] as? String { url = URL(string: href) }
      if message["pageClosed"] as? Bool == true {
        continuation.resume(throwing: PageDeparted())
      } else if message["noPage"] as? Bool == true {
        continuation.resume(throwing: E2EFailure.noPage)
      } else if message["ok"] as? Bool == false {
        continuation.resume(throwing: E2EFailure.remote(message["error"] as? String ?? "unknown"))
      } else if let value = try? JSONSerialization.data(
        withJSONObject: message["value"] ?? NSNull(), options: .fragmentsAllowed)
      {
        continuation.resume(returning: value)
      } else {
        continuation.resume(throwing: E2EFailure.invalidResponse)
      }
      return
    }
    let event = message["event"] as? String
    if event == "page-hello", let id {
      lastArrival = (id, message["href"] as? String ?? "", .now)
      if waitingForDocument && id != pageID { pageID = id }
    }
    guard id != nil, id == pageID else { return }
    switch event {
    case "page-hello", "navigated":
      navigation += 1
      if let href = message["href"] as? String { url = URL(string: href) }
    case "console":
      record(
        .init(
          type: message["type"] as? String ?? "log", text: message["text"] as? String ?? "",
          location: message["url"] as? String))
    case "pageerror":
      record(.init(type: "pageerror", text: message["message"] as? String ?? "Error"))
    case "dialog":
      let dialog = E2EEvent.dialog(
        type: message["type"] as? String ?? "alert", message: message["message"] as? String ?? "",
        defaultValue: message["defaultValue"] as? String ?? "")
      for listener in listeners.values { listener.yield(dialog) }
    case "page-closed": pageID = nil
    default: break
    }
  }
  private func fail(_ key: String, _ error: any Error) {
    pending.removeValue(forKey: key)?.resume(throwing: error)
  }
  private func request(_ body: [String: Any], timeout: Int) async throws -> Data {
    guard !closed else { throw E2EFailure.closed }
    try Task.checkCancellation()
    let id = UUID().uuidString
    let frame = String(
      decoding: try JSONSerialization.data(
        withJSONObject: body.merging(["id": id]) { _, new in new }), as: UTF8.self)
    let timer = Task {
      try await Task.sleep(for: .milliseconds(timeout))
      fail(id, E2EFailure.timeout("page request"))
    }
    defer { timer.cancel() }
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        pending[id] = continuation
        Task {
          do { try await channel.send(frame) } catch { fail(id, error) }
        }
      }
    } onCancel: {
      Task { await self.fail(id, CancellationError()) }
    }
  }
  private func command(_ action: [String: Any], timeout: Int? = nil) async throws -> Data {
    guard !closed else { throw E2EFailure.closed }
    let budget = timeout ?? options.timeout
    if pageID == nil { try await selectPage(preferred: nil, timeout: budget) }
    guard let selected = pageID else { throw E2EFailure.noPage }
    let dispatched = ContinuousClock.now
    do {
      return try await request(["op": "cmd", "pageId": selected, "cmd": action], timeout: budget)
    } catch is PageDeparted {
      // The action was delivered. Never repeat it on the next document.
      if action["op"] as? String == "evaluate" {
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(navigationTimeout))
        while true {
          if closed { throw E2EFailure.closed }
          if let arrival = lastArrival, arrival.time >= dispatched, arrival.id != selected {
            pageID = arrival.id
            url = URL(string: arrival.href)
            if let size = requestedSize {
              do { try await viewport(size) } catch E2EFailure.unsupported { requestedSize = nil }
            }
            break
          }
          guard ContinuousClock.now < deadline else {
            throw E2EFailure.timeout("replacement document")
          }
          try await Task.sleep(for: .milliseconds(25))
        }
      }
      return try JSONSerialization.data(withJSONObject: ["ok": true, "navigated": true])
    } catch E2EFailure.noPage {
      // The hub confirms the action was never delivered. A timeout is not safe to retry.
      try await selectPage(preferred: nil, timeout: budget)
      guard let replacement = pageID else { throw E2EFailure.noPage }
      return try await request(
        ["op": "cmd", "pageId": replacement, "cmd": action], timeout: budget)
    }
  }
  public func evaluate<Value: Decodable & Sendable>(
    _ source: String, as type: Value.Type, argument: Data? = nil
  ) async throws -> Value {
    var payload: [String: Any] = ["op": "evaluate", "source": source]
    if let argument {
      payload["arg"] = try JSONSerialization.jsonObject(with: argument, options: .fragmentsAllowed)
    }
    return try JSONDecoder().decode(type, from: await command(payload))
  }
  @discardableResult public func viewport(_ size: E2EViewport) async throws -> E2EViewport {
    guard size.width > 0, size.height > 0 else { throw E2EFailure.unsupported("viewport") }
    let actual = try JSONDecoder().decode(
      E2EViewport.self,
      from: await command(["op": "viewport", "width": size.width, "height": size.height]))
    guard actual.width > 0, actual.height > 0, abs(actual.width - size.width) <= 2,
      abs(actual.height - size.height) <= 2
    else {
      throw E2EFailure.unsupported(
        "The preview host cannot resize this tab. Use a framed preview or Playwright.")
    }
    requestedSize = size
    return actual
  }
  public func navigate(_ destination: Navigation) async throws {
    guard !waitingForDocument else { throw E2EFailure.unsupported("concurrent navigation") }
    let previous = navigation
    let originalPage = pageID
    var payload: [String: Any]
    var history = false
    switch destination {
    case .goto(let path):
      guard let target = URL(string: path, relativeTo: options.baseURL ?? url)?.absoluteURL,
        ["http", "https"].contains(target.scheme?.lowercased() ?? "")
      else { throw URLError(.badURL) }
      payload = ["op": "goto", "url": target.absoluteString]
    case .reload: payload = ["op": "reload"]
    case .back, .forward:
      history = true
      let delta = if case .back = destination { -1 } else { 1 }
      payload = ["op": "history", "delta": delta]
    }
    waitingForDocument = true
    defer { waitingForDocument = false }
    let began = ContinuousClock.now
    let deadline = began.advanced(by: .milliseconds(options.navigationTimeout))
    _ = try await command(payload, timeout: options.navigationTimeout)
    while navigation == previous {
      if closed { throw E2EFailure.closed }
      if history && ContinuousClock.now >= began.advanced(by: .milliseconds(1500)) { break }
      guard ContinuousClock.now < deadline else { throw E2EFailure.timeout("navigation") }
      try await Task.sleep(for: .milliseconds(25))
    }
    if originalPage != pageID, let size = requestedSize {
      do { _ = try await viewport(size) } catch E2EFailure.unsupported { requestedSize = nil }
    }
    while try await evaluate("() => document.readyState", as: String.self) != "complete" {
      guard ContinuousClock.now < deadline else { throw E2EFailure.timeout("document") }
      try await Task.sleep(for: .milliseconds(50))
    }
  }
  public func close() async {
    guard !closed else { return }
    closed = true
    reader?.cancel()
    reader = nil
    for continuation in pending.values { continuation.resume(throwing: E2EFailure.closed) }
    pending.removeAll()
    for listener in listeners.values {
      listener.yield(.close)
      listener.finish()
    }
    listeners.removeAll()
    await channel.close()
  }
}

public struct E2EFixtures: Sendable {
  public let allow: [String?]
  public init(allow: [String?] = []) { self.allow = allow }
  public func unexpected(_ entries: [E2EConsoleEntry]) -> [E2EConsoleEntry] {
    let ignored = [
      #"\[vite\].*connecting"#, #"\[vite\].*server connection lost"#, "service worker.*404",
      "devtools failed to load source ?map.*https://",
    ]
    return entries.filter { entry in
      guard ["error", "pageerror", "console.error"].contains(entry.type) else { return false }
      if ignored.contains(where: {
        entry.text.range(of: $0, options: [.regularExpression, .caseInsensitive]) != nil
      }) {
        return false
      }
      return !allow.contains { rule in
        guard let rule else { return true }
        guard let expression = try? NSRegularExpression(pattern: rule) else {
          return entry.text.contains(rule)
        }
        return expression.firstMatch(
          in: entry.text, range: NSRange(entry.text.startIndex..., in: entry.text)) != nil
      }
    }
  }
  public func run<Result: Sendable>(
    _ page: E2EPage, body: @Sendable (E2EPage) async throws -> Result
  ) async throws -> Result {
    do {
      let result = try await body(page)
      // A round trip ensures preceding console frames have reached the reader.
      _ = try await page.evaluate("() => true", as: Bool.self)
      try await page.finishReplay()
      let errors = unexpected(await page.console)
      await page.close()
      guard errors.isEmpty else { throw E2EFailure.console(errors) }
      return result
    } catch {
      try? await page.finishReplay()
      await page.close()
      throw error
    }
  }
  public func expectText(_ expected: String, selector: String, page: E2EPage, timeout: Int = 5000)
    async throws
  {
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(timeout))
    let source =
      "selector => Array.from(document.querySelectorAll(selector), el => el.textContent.trim())"
    let arg = try JSONEncoder().encode(selector)
    repeat {
      let texts = try await page.evaluate(source, as: [String].self, argument: arg)
      if texts.count > 1 { throw E2EFailure.strictMode(selector, texts.count) }
      if texts.first == expected { return }
      try await Task.sleep(for: .milliseconds(50))
    } while ContinuousClock.now < deadline
    throw E2EFailure.timeout(selector)
  }
}

extension E2EFailure: LocalizedError {
  public var errorDescription: String? {
    switch self {
    case .noPage:
      return "No preview page is attached. Open the IDE preview or use MOL_E2E_PROVIDER=playwright."
    case .unsupported(let reason), .remote(let reason): return reason
    case .timeout(let action): return "Timed out waiting for " + action
    case .strictMode(let selector, let count):
      return "Strict mode violation. \(selector) resolved to \(count) elements."
    case .closed: return "The browser or preview connection closed."
    case .invalidResponse: return "Invalid browser response."
    case .console(let entries):
      return entries.map { $0.type + " " + $0.text }.joined(separator: "\n")
    }
  }
}

private actor PreviewHistory {
  static let shared = PreviewHistory()
  private var empty: [Int: ContinuousClock.Instant] = [:]
  func recent(_ port: Int) -> Bool {
    guard let time = empty[port] else { return false }
    return time.duration(to: .now) < .seconds(60)
  }
  func remember(_ port: Int, empty: Bool) { self.empty[port] = empty ? .now : nil }
}

/// Discovery uses only the local hub's own driver file and a loopback connection.
public struct PreviewProvider: E2EProvider {
  public let name = "preview"
  public let candidatePorts: [Int]
  public var port: Int { candidatePorts.first ?? 5173 }
  public let preferred: String?
  private let connectTimeout: Int
  private let token: String?
  private let tokenDirectory: URL?
  private var endpoint: URL?
  private let socket: (@Sendable () -> any Realtime)?
  public init(
    port: Int? = nil, token: String? = nil, preferred: String? = nil, connectTimeout: Int = 5000,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    tokenDirectory: URL? = FileManager.default.temporaryDirectory,
    socket: (@Sendable () -> any Realtime)? = nil
  ) {
    var ports: [Int] = []
    for value in [
      port, Int(environment["MOL_E2E_PREVIEW_PORT"] ?? ""), 5173,
      Int(environment["VITE_PORT"] ?? ""), 3000,
    ] {
      if let value, (1...65535).contains(value), !ports.contains(value) { ports.append(value) }
    }
    candidatePorts = ports
    self.connectTimeout = max(1, connectTimeout)
    self.token = token ?? environment["MOL_E2E_TOKEN"]
    self.preferred = preferred
    self.socket = socket
    self.tokenDirectory = tokenDirectory
  }
  /// Explicit hub URLs disable port discovery. Never forward a driver token
  /// to a remote host, DNS name or caller-supplied query.
  public init(
    endpoint: URL, token: String? = nil, preferred: String? = nil, connectTimeout: Int = 5000,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    tokenDirectory: URL? = FileManager.default.temporaryDirectory
  ) throws {
    guard endpoint.scheme == "ws", endpoint.host == "127.0.0.1",
      endpoint.user == nil, endpoint.password == nil, endpoint.query == nil,
      endpoint.fragment == nil,
      (1...65535).contains(endpoint.port ?? 80), !endpoint.path.isEmpty
    else { throw URLError(.badURL) }
    self.init(
      port: endpoint.port ?? 80, token: token, preferred: preferred, connectTimeout: connectTimeout,
      environment: environment, tokenDirectory: tokenDirectory)
    self.endpoint = endpoint
  }
  private var ports: [Int] { endpoint.map { [$0.port ?? 80] } ?? candidatePorts }
  public func listPreviewPages() async throws -> [E2EPage.Peer] {
    var lastFailure: (any Error)?
    for port in ports {
      guard let token = driver(port) else { continue }
      do {
        return try await E2EPage.listPeers(openChannel(port, token: token), timeout: connectTimeout)
      } catch is CancellationError { throw CancellationError() } catch { lastFailure = error }
    }
    throw lastFailure ?? E2EFailure.unsupported("MOL_E2E_TOKEN")
  }
  private struct Driver: Decodable {
    let token: String
    let port: Int?
  }
  private func driver(_ port: Int) -> String? {
    if let token, !token.isEmpty { return token }
    guard let path = tokenDirectory?.appendingPathComponent("mol-e2e-\(port).json"),
      let bytes = try? Data(contentsOf: path),
      let driver = try? JSONDecoder().decode(Driver.self, from: bytes),
      driver.port == nil || driver.port == port, !driver.token.isEmpty
    else { return nil }
    return driver.token
  }
  public func connect(_ options: E2EOptions = .init()) async throws -> E2EPage {
    var lastFailure: (any Error)?
    for port in ports {
      guard let token = driver(port) else { continue }
      do {
        let page = try await open(port, token: token, options: options)
        await PreviewHistory.shared.remember(port, empty: false)
        return page
      } catch E2EFailure.noPage {
        await PreviewHistory.shared.remember(port, empty: true)
        throw E2EFailure.noPage
      } catch is CancellationError { throw CancellationError() } catch { lastFailure = error }
    }
    throw lastFailure ?? E2EFailure.unsupported("MOL_E2E_TOKEN")
  }
  private func openChannel(_ port: Int, token: String) async throws -> any E2EChannel {
    var components = URLComponents()
    components.scheme = "ws"
    components.host = "127.0.0.1"
    components.port = port
    components.path = endpoint?.path ?? "/__mol/e2e"
    components.queryItems = [
      .init(name: "role", value: "driver"), .init(name: "token", value: token),
    ]
    components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(
      of: "+", with: "%2B")
    guard let url = components.url else { throw URLError(.badURL) }
    let channel: any E2EChannel
    #if os(Linux)
      if socket == nil {
        let process = try BrowserProcess.preview()
        try await process.send(url.absoluteString)
        channel = process
      } else {
        channel = try await openSocket(url)
      }
    #else
      channel = try await openSocket(url)
    #endif
    return channel
  }
  private func open(_ port: Int, token: String, options: E2EOptions) async throws -> E2EPage {
    let channel = try await openChannel(port, token: token)
    let timeout = await PreviewHistory.shared.recent(port) ? 0 : connectTimeout
    return try await E2EPage.attach(
      channel, options: options, preferred: preferred, connectTimeout: timeout, preferViewport: true
    )
  }
  private func openSocket(_ url: URL) async throws -> PreviewSocket {
    let connection = socket?() ?? WebSocketClient()
    do { try await connection.connect(url) } catch {
      await connection.close()
      throw error
    }
    return PreviewSocket(socket: connection)
  }
}

public struct PlaywrightProvider: E2EProvider {
  public enum Browser: String, Sendable, Codable { case chromium, firefox, webkit }
  public struct LaunchOptions: Sendable, Codable {
    public var clipboard: Bool
    public var recordVideo: Bool
    public var executablePath: String?
    public var channel: String?
    public var args: [String]
    public var slowMo: Int?
    public var timeout: Int?
    public init(
      executablePath: String? = nil, channel: String? = nil, args: [String] = [],
      slowMo: Int? = nil, timeout: Int? = nil, clipboard: Bool = false, recordVideo: Bool = false
    ) {
      self.executablePath = executablePath
      self.channel = channel
      self.args = args
      self.slowMo = slowMo
      self.clipboard = clipboard
      self.recordVideo = recordVideo
      self.timeout = timeout
    }
  }
  public struct Launch: Sendable, Codable {
    public let recordReplay: Bool
    public let recorderPath: String?
    public let installArgs: [String]?
    public let launchOptions: LaunchOptions
    public let browser: Browser
    public let headless: Bool
    public let options: E2EOptions
  }
  public let name = "playwright"
  public let browser: Browser
  public let headed: Bool
  public let launchOptions: LaunchOptions
  public let installArgs: [String]?
  public let replayDirectory: URL?
  private let recorderPath: String?
  public static func installationArguments(
    _ browser: Browser, headed: Bool, options: LaunchOptions = .init(),
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) -> [String]? {
    guard environment["MOL_E2E_SKIP_BROWSER_INSTALL"] != "1", options.executablePath == nil,
      options.channel == nil || options.channel == "chromium",
      (environment["PW_TEST_CONNECT_WS_ENDPOINT"] ?? "").isEmpty,
      (environment["SELENIUM_REMOTE_URL"] ?? "").isEmpty
    else { return nil }
    guard browser == .chromium else { return [browser.rawValue] }
    let debug =
      environment["PWDEBUG"] ?? environment["npm_config_pwdebug"] ?? environment[
        "npm_package_config_pwdebug"] ?? ""
    let inspector = !["", "0", "false", "console"].contains(debug)
    return [
      headed || inspector || options.channel == "chromium" ? "--no-shell" : "--only-shell",
      "chromium",
    ]
  }
  private let launch: (@Sendable (Launch) async throws -> any E2EChannel)?
  public init(
    browser: Browser? = nil, headed: Bool? = nil, launchOptions: LaunchOptions = .init(),
    installIfMissing: Bool = false, replayDirectory: URL? = nil,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    launch: (@Sendable (Launch) async throws -> any E2EChannel)? = nil
  ) throws {
    guard let resolved = browser ?? Browser(rawValue: environment["MOL_E2E_BROWSER"] ?? "chromium")
    else { throw E2EFailure.unsupported("MOL_E2E_BROWSER") }
    self.replayDirectory =
      environment["MOL_E2E_RRWEB"] == "1"
      ? replayDirectory
        ?? FileManager.default.temporaryDirectory.appendingPathComponent(
          "molecule-e2e-" + UUID().uuidString)
      : nil
    self.recorderPath = environment["MOL_E2E_RRWEB_SCRIPT"]
    self.launchOptions = launchOptions
    self.browser = resolved
    self.headed = headed ?? (environment["MOL_E2E_HEADED"] == "1")
    self.installArgs =
      installIfMissing
      ? Self.installationArguments(
        resolved, headed: self.headed, options: launchOptions, environment: environment) : nil
    self.launch = launch
  }
  public func connect(_ options: E2EOptions = .init()) async throws -> E2EPage {
    let spec = Launch(
      recordReplay: replayDirectory != nil, recorderPath: recorderPath, installArgs: installArgs,
      launchOptions: launchOptions, browser: browser, headless: !headed,
      options: options)
    let channel: any E2EChannel
    if let launch {
      channel = try await launch(spec)
    } else {
      #if os(macOS) || os(Linux)
        try await PlaywrightInstallation.prepare(self)
        channel = try BrowserProcess.playwright(spec)
      #else
        throw E2EFailure.unsupported("Playwright requires a desktop host")
      #endif
    }
    let page = try await E2EPage.attach(
      channel, options: options, connectTimeout: installArgs == nil ? options.timeout : 270000)
    await page.recordReplay(in: replayDirectory)
    return page
  }
}

#if os(macOS) || os(Linux)
  /// Run in the test project's directory with @playwright/test and its selected browser installed.
  /// Only framed JSON travels over stdin. Evaluation runs in the isolated page.
  private actor BrowserProcess: E2EChannel {
    static func playwright(_ spec: PlaywrightProvider.Launch) throws -> BrowserProcess {
      try BrowserProcess(
        bridge, config: String(decoding: try JSONEncoder().encode(spec), as: UTF8.self))
    }
    #if os(Linux)
      /// FoundationNetworking lacks a working WebSocket transport on some Linux distributions.
      /// The local hub URL arrives through stdin so its credential never appears in argv.
      static func preview() throws -> BrowserProcess {
        try BrowserProcess(
          #"""
          const lines = require('node:readline').createInterface({input:process.stdin})
          const WebSocket = require('ws')
          let socket, pending = []
          lines.on('line', line => {
            if (!socket) {
              socket = new WebSocket(line)
              socket.on('open', () => { for (const msg of pending) socket.send(msg); pending=[] })
              socket.on('message', raw => process.stdout.write(raw.toString() + '\n'))
              socket.on('error', () => socket.terminate())
              socket.on('close', () => { lines.close(); process.stdin.destroy() })
            } else if (socket.readyState === WebSocket.OPEN) socket.send(line)
            else pending.push(line)
          })
          lines.on('close', () => { if (socket) socket.terminate() })
          """#, config: "")
      }
    #endif
    private static let bridge = #"""
      const {createInterface} = require('node:readline')
      const config = JSON.parse(process.argv[1])
      const send = msg => process.stdout.write(JSON.stringify(msg) + '\n')
      const pageId = 'playwright'
      async function main() {
        const { clipboard, recordVideo, ...launchOptions } = config.launchOptions
        const launch = () => require('@playwright/test')[config.browser].launch({headless:config.headless,...launchOptions})
        const browser=await launch()
        const fs=require('node:fs'), path=require('node:path')
        let directory
        const work=()=>directory??=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mol-playwright-'))
        try {
          const o = config.options
          const context = await browser.newContext({baseURL:o.baseURL,viewport:o.viewport,
            ...(recordVideo?{recordVideo:{dir:work()}}:{})})
          if (clipboard) {
            const url = new URL(o.baseURL)
            if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || config.browser !== "chromium") throw Error("Clipboard permission is scoped to loopback Chromium fixtures")
            await context.grantPermissions(["clipboard-read","clipboard-write"],{origin:url.origin})
          }
          context.setDefaultTimeout(o.timeout)
          context.setDefaultNavigationTimeout(o.navigationTimeout)
          const runtime = require.resolve.paths('@molecule/app-e2e-fixtures-default')
            .map(root => require('node:path').join(root, '@molecule/app-e2e-fixtures-default/dist/runtime.js'))
            .find(path => require('node:fs').existsSync(path))
          if (runtime) {
            const {installE2ERuntime} = await import(require('node:url').pathToFileURL(runtime).href)
            await context.addInitScript({content:'globalThis.__molInstallFixtures=(' + String(installE2ERuntime) + ');globalThis.__molInstallFixtures()'})
          }
          let capture
          if (config.recordReplay) {
            const begin = () => {
              if (window !== window.top || window.__rrwebEvents) return
              window.__rrwebEvents = []
              const start = () => {
                if (window.rrweb?.record && !window.__molStopReplay) {
                  window.__molStopReplay = window.rrweb.record({
                    emit:event => window.__rrwebEvents.push(event),
                    maskAllInputs:true
                  })
                }
              }
              if (document.readyState === 'loading') addEventListener('DOMContentLoaded',start,{once:true})
              else start()
              addEventListener('load',start,{once:true})
            }
            const local = config.recorderPath || require.resolve.paths('rrweb')
              .map(root => require('node:path').join(root,'rrweb/dist/rrweb-all.min.js'))
              .find(path => require('node:fs').existsSync(path))
            const recorder = local ? require('node:fs').readFileSync(local,'utf8') : ''
            // Playwright may evaluate the bundle inside a function, leaving its var local.
            capture = recorder + '\n;if (typeof rrweb !== "undefined") window.rrweb = rrweb;\n;(' + String(begin) + ')()'
            await context.addInitScript({content:capture})
          }
          const page = await context.newPage()
          if (capture && !await page.evaluate(() => !!window.__rrwebEvents)) await page.evaluate(capture)
          if (runtime && !await page.evaluate(() => !!globalThis.__molE2E)) {
            const {installE2ERuntime} = await import(require('node:url').pathToFileURL(runtime).href)
            await page.evaluate(installE2ERuntime)
          }
          page.on('dialog', async d => {
            send({event:'dialog',pageId,type:d.type(),message:d.message(),defaultValue:d.defaultValue()})
            await d.dismiss()
          })
          page.on('console', m => send({event:'console',pageId,type:m.type(),text:m.text(),url:m.location().url}))
          page.on('pageerror', e => send({event:'pageerror',pageId,message:e.message}))
          const routes=new Map()
          const lines = createInterface({input:process.stdin})
          for await (const line of lines) {
            const {id,op,cmd:c} = JSON.parse(line)
            try {
              let value
              if (op === 'list') value = [{id:pageId,href:page.url(),hidden:false,lastSeen:Date.now()}]
              else if (c.op === 'viewport') {
                await page.setViewportSize({width:c.width,height:c.height})
                value = page.viewportSize()
              } else if (c.op === 'screenshot') {
                value=(await page.screenshot(c.options)).toString('base64')
              } else if (c.op === 'traceStart') {
                await context.tracing.start(c.options)
                value=true
              } else if (c.op === 'traceStop') {
                const file=path.join(work(),'trace.zip')
                await context.tracing.stop({path:file})
                value=fs.readFileSync(file).toString('base64')
                fs.unlinkSync(file)
              } else if (c.op === 'video') {
                const video=page.video()
                if(!video)throw Error('Set recordVideo before connecting Playwright')
                await page.close()
                await context.close()
                value=fs.readFileSync(await video.path()).toString('base64')
              } else if (c.op === 'route' || c.op === 'unroute') {
                const current=new URL(page.url()),target=new URL(c.options.path,current)
                if(current.origin!==target.origin||!['http:','https:'].includes(current.protocol))throw Error('Route must be same-origin')
                const href=target.href
                if(routes.has(href)){
                  await page.unroute(routes.get(href))
                  routes.delete(href)
                }
                if(c.op==='route'){
                  const match=url=>url.href===href
                  await page.route(match,route=>route.fulfill({status:c.options.status,headers:c.options.headers,body:Buffer.from(c.options.data,'base64')}))
                  routes.set(href,match)
                }
                value=true
              } else if (c.op === 'evaluate') {
                value = await page.evaluate('(' + c.source + ')(' + JSON.stringify(c.arg) + ')')
              } else {
                if (c.op === 'goto') await page.goto(c.url)
                else if (c.op === 'reload') await page.reload()
                else if (c.op === 'history') await (c.delta < 0 ? page.goBack() : page.goForward())
                else throw new Error('Unsupported page command')
                send({event:'navigated',pageId,href:page.url()})
              }
              send({id,pageId,ok:true,href:page.url(),value})
            } catch (e) { send({id,pageId,ok:false,error:e.message}) }
          }
          await context.close()
        } finally {
          try { await browser.close() } finally {if(directory)fs.rmSync(directory,{recursive:true,force:true})}
        }
      }
      main().catch(e=>{
        send({event:'launch-error',message:e.message + '\nInstall with npx playwright install ' + config.browser})
        process.exitCode = 1
        process.stdin.destroy()
      })
      """#
    private let process: Process
    private let input, output: FileHandle
    private var buffer = Data()
    private init(_ script: String, config: String) throws {
      let child = Process()
      let stdin = Pipe()
      let stdout = Pipe()
      child.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      child.arguments = [
        "node", "-e", script, config,
      ]
      child.standardInput = stdin
      child.standardOutput = stdout
      process = child
      input = stdin.fileHandleForWriting
      output = stdout.fileHandleForReading
      try child.run()
    }
    func send(_ frame: String) throws {
      guard process.isRunning else { throw E2EFailure.closed }
      try input.write(contentsOf: Data((frame + "\n").utf8))
    }
    func receive() async throws -> Data {
      while true {
        if let newline = buffer.firstIndex(of: 10) {
          let line = Data(buffer[..<newline])
          buffer.removeSubrange(...newline)
          return line
        }
        let chunk: Data = await withCheckedContinuation { continuation in
          DispatchQueue.global().async { [output] in
            continuation.resume(returning: output.availableData)
          }
        }
        guard !chunk.isEmpty else { throw E2EFailure.closed }
        buffer.append(chunk)
      }
    }
    func close() async {
      try? input.close()
      let deadline = ContinuousClock.now.advanced(by: .seconds(2))
      while process.isRunning && !Task.isCancelled && ContinuousClock.now < deadline {
        try? await Task.sleep(for: .milliseconds(20))
      }
      if process.isRunning { process.terminate() }
    }
  }
#endif
