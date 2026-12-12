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
  private var pending: [String: CheckedContinuation<Data, Error>] = [:]
  private let channel: any E2EChannel
  private let options: E2EOptions
  private var reader: Task<Void, Never>?
  private var navigation = 0
  private var waitingForDocument = false
  private init(channel: any E2EChannel, options: E2EOptions) {
    self.channel = channel
    self.options = options
  }
  public static func attach(
    _ channel: any E2EChannel, options: E2EOptions = .init(), preferred: String? = nil
  ) async throws -> E2EPage {
    let page = E2EPage(channel: channel, options: options)
    do {
      try await page.start(preferred: preferred)
      if let viewport = options.viewport { _ = try await page.viewport(viewport) }
      return page
    } catch {
      await page.close()
      throw error
    }
  }
  private struct Peer: Decodable {
    let id, href: String
    let hidden: Bool
    let lastSeen: Double
  }
  private func start(preferred: String?) async throws {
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
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(options.timeout))
    repeat {
      let data = try await request(["op": "list"], timeout: options.timeout)
      let peers = try JSONDecoder().decode([Peer].self, from: data)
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
      try await Task.sleep(for: .milliseconds(50))
    } while ContinuousClock.now < deadline
    throw E2EFailure.noPage
  }
  private func received(_ data: Data) {
    guard let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return
    }
    let id = message["pageId"] as? String
    if let key = message["id"] as? String, let continuation = pending.removeValue(forKey: key) {
      if id == pageID, let href = message["href"] as? String { url = URL(string: href) }
      if message["noPage"] as? Bool == true {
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
    if event == "page-hello", waitingForDocument, let id, id != pageID { pageID = id }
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
    guard let pageID else { throw E2EFailure.noPage }
    return try await request(
      ["op": "cmd", "pageId": pageID, "cmd": action], timeout: timeout ?? options.timeout)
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
    return try JSONDecoder().decode(
      E2EViewport.self,
      from: await command(["op": "viewport", "width": size.width, "height": size.height]))
  }
  public func navigate(_ destination: Navigation) async throws {
    guard !waitingForDocument else { throw E2EFailure.unsupported("concurrent navigation") }
    let previous = navigation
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
      let errors = unexpected(await page.console)
      await page.close()
      guard errors.isEmpty else { throw E2EFailure.console(errors) }
      return result
    } catch {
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

/// Explicit local driver credentials keep the IDE preview token out of logs and source files.
public struct PreviewProvider: E2EProvider {
  public let name = "preview"
  public let port: Int
  public let preferred: String?
  private let token: String?
  private let socket: @Sendable () -> any Realtime
  public init(
    port: Int? = nil, token: String? = nil, preferred: String? = nil,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    socket: @escaping @Sendable () -> any Realtime = { WebSocketClient() }
  ) {
    self.port = port ?? Int(environment["MOL_E2E_PREVIEW_PORT"] ?? "") ?? 5173
    self.token = token ?? environment["MOL_E2E_TOKEN"]
    self.preferred = preferred
    self.socket = socket
  }
  public func connect(_ options: E2EOptions = .init()) async throws -> E2EPage {
    guard let token, !token.isEmpty else { throw E2EFailure.unsupported("MOL_E2E_TOKEN") }
    guard (1...65535).contains(port) else { throw URLError(.badURL) }
    var components = URLComponents()
    components.scheme = "ws"
    components.host = "127.0.0.1"
    components.port = port
    components.path = "/__mol/e2e"
    components.queryItems = [
      .init(name: "role", value: "driver"), .init(name: "token", value: token),
    ]
    components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(
      of: "+", with: "%2B")
    guard let url = components.url else { throw URLError(.badURL) }
    let connection = socket()
    do { try await connection.connect(url) } catch {
      await connection.close()
      throw error
    }
    return try await E2EPage.attach(
      PreviewSocket(socket: connection), options: options, preferred: preferred)
  }
}

public struct PlaywrightProvider: E2EProvider {
  public enum Browser: String, Sendable, Codable { case chromium, firefox, webkit }
  public struct Launch: Sendable, Codable {
    public let browser: Browser
    public let headless: Bool
    public let options: E2EOptions
  }
  public let name = "playwright"
  public let browser: Browser
  public let headed: Bool
  private let launch: (@Sendable (Launch) async throws -> any E2EChannel)?
  public init(
    browser: Browser? = nil, headed: Bool? = nil,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    launch: (@Sendable (Launch) async throws -> any E2EChannel)? = nil
  ) throws {
    guard let resolved = browser ?? Browser(rawValue: environment["MOL_E2E_BROWSER"] ?? "chromium")
    else { throw E2EFailure.unsupported("MOL_E2E_BROWSER") }
    self.browser = resolved
    self.headed = headed ?? (environment["MOL_E2E_HEADED"] == "1")
    self.launch = launch
  }
  public func connect(_ options: E2EOptions = .init()) async throws -> E2EPage {
    let spec = Launch(browser: browser, headless: !headed, options: options)
    let channel: any E2EChannel
    if let launch {
      channel = try await launch(spec)
    } else {
      #if os(macOS) || os(Linux)
        channel = try PlaywrightProcess(spec)
      #else
        throw E2EFailure.unsupported("Playwright requires a desktop host")
      #endif
    }
    return try await E2EPage.attach(channel, options: options)
  }
}

#if os(macOS) || os(Linux)
  /// Run in the test project's directory with @playwright/test and its selected browser installed.
  /// Only framed JSON travels over stdin. Evaluation runs in the isolated page.
  private actor PlaywrightProcess: E2EChannel {
    private static let bridge = #"""
      const {createInterface} = require('node:readline')
      const config = JSON.parse(process.argv[1])
      const send = msg => process.stdout.write(JSON.stringify(msg) + '\n')
      const pageId = 'playwright'
      async function main() {
        const browser = await require('@playwright/test')[config.browser].launch({headless:config.headless})
        try {
          const o = config.options
          const context = await browser.newContext({baseURL:o.baseURL,viewport:o.viewport})
          context.setDefaultTimeout(o.timeout)
          context.setDefaultNavigationTimeout(o.navigationTimeout)
          const page = await context.newPage()
          page.on('console', m => send({event:'console',pageId,type:m.type(),text:m.text(),url:m.location().url}))
          page.on('pageerror', e => send({event:'pageerror',pageId,message:e.message}))
          const lines = createInterface({input:process.stdin})
          for await (const line of lines) {
            const {id,op,cmd:c} = JSON.parse(line)
            try {
              let value
              if (op === 'list') value = [{id:pageId,href:page.url(),hidden:false,lastSeen:Date.now()}]
              else if (c.op === 'viewport') {
                await page.setViewportSize({width:c.width,height:c.height})
                value = page.viewportSize()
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
        } finally { await browser.close() }
      }
      main().catch(e=>{ console.error(e.message); process.exitCode = 1; process.stdin.destroy() })
      """#
    private let process: Process
    private let input, output: FileHandle
    private var buffer = Data()
    init(_ spec: PlaywrightProvider.Launch) throws {
      let child = Process()
      let stdin = Pipe()
      let stdout = Pipe()
      child.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      child.arguments = [
        "node", "-e", Self.bridge, String(decoding: try JSONEncoder().encode(spec), as: UTF8.self),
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
