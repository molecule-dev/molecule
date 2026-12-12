import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private func webLiteral<T: Encodable>(_ value: T) throws -> String {
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
  return String(decoding: try encoder.encode(value), as: UTF8.self)
}

/// The same commit-time boundary is embedded in the running document and the
/// released asset. An older client can therefore summarize only newer changes.
public struct ReleaseAssets: Codable, Equatable, Sendable {
  public struct Note: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case feat, fix, perf, other }
    public let type: Kind
    public let time: String
    public let text: String?
    public init?(time: String, subject: String, body: String = "") {
      let trailer = body.split(whereSeparator: { $0.isNewline }).compactMap { line -> String? in
        let prefix = "release-note:"
        guard line.lowercased().hasPrefix(prefix) else { return nil }
        let text = line.dropFirst(prefix.count).trimmingCharacters(in: .whitespaces)
        return text.isEmpty ? nil : text
      }.first
      guard trailer?.lowercased() != "none" else { return nil }
      let parsed = subject.trimmingCharacters(in: .whitespacesAndNewlines).wholeMatch(
        of: /([a-zA-Z0-9_]+)(?:\([^)]*\))?!?:\s*(.+)/)
      let kind = parsed.map { $0.1.lowercased() } ?? ""
      guard !["test", "tests", "ci", "docs", "style", "build"].contains(kind) else { return nil }
      let type = Kind(rawValue: kind) ?? .other
      self.type = type
      self.time = time
      let description = trailer ?? (type == .other ? nil : parsed.map { String($0.2) })
      let trimmed = description?.trimmingCharacters(in: .whitespacesAndNewlines).replacing(
        /\.+$/, with: ""
      ).trimmingCharacters(in: .whitespaces)
      if let trimmed, !trimmed.isEmpty {
        text = trimmed.prefix(1).uppercased() + trimmed.dropFirst()
      } else {
        text = nil
      }
    }
  }
  public static let filename = "release-notes.json"
  public static let metaName = "molecule-build-time"
  public let builtAt: String?
  public let entries: [Note]
  public init(builtAt: String? = nil, entries: [Note] = []) {
    self.builtAt = builtAt
    self.entries = entries
  }
  public init(builtAt: String?, log: String) {
    self.init(
      builtAt: builtAt,
      entries: log.split(separator: "\u{1e}").compactMap { record in
        let fields = record.drop(while: { $0.isNewline }).split(
          separator: "\u{1f}", maxSplits: 2, omittingEmptySubsequences: false)
        guard fields.count >= 2 else { return nil }
        return Note(
          time: String(fields[0]), subject: String(fields[1]),
          body: fields.count > 2 ? String(fields[2]) : "")
      })
  }
  public var metadata: [String: String]? {
    guard let builtAt, !builtAt.isEmpty else { return nil }
    return ["name": Self.metaName, "content": builtAt]
  }
  public func write(to directory: URL) throws {
    guard directory.isFileURL else { throw URLError(.badURL) }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try JSONEncoder().encode(self).write(
      to: directory.appendingPathComponent(Self.filename), options: .atomic)
  }
  public func notes() throws -> WebReleaseNotes {
    try JSONDecoder().decode(WebReleaseNotes.self, from: JSONEncoder().encode(self))
  }
  #if os(macOS) || os(Linux)
    /// Read release history at build time. Do not execute shell fragments or
    /// interpret the revision as a command option. Missing Git metadata is valid.
    public static func read(from directory: URL, revision: String? = nil, limit: Int = 200) -> Self
    {
      let source = revision ?? ProcessInfo.processInfo.environment["MOLECULE_BUILD_REV"] ?? "HEAD"
      guard directory.isFileURL, !source.hasPrefix("-"), !source.contains("\0"), limit > 0 else {
        return .init()
      }
      func git(_ arguments: [String]) throws -> String {
        let process = Process()
        process.currentDirectoryURL = directory
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = ["--no-pager", "log"] + arguments
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        let output = Pipe()
        process.standardOutput = output
        try process.run()
        var data = Data()
        while true {
          let bytes = output.fileHandleForReading.availableData
          if bytes.isEmpty { break }
          guard data.count + bytes.count <= 16 * 1024 * 1024 else {
            process.terminate()
            output.fileHandleForReading.closeFile()
            process.waitUntilExit()
            throw CocoaError(.fileReadTooLarge)
          }
          data.append(bytes)
        }
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw CocoaError(.fileReadUnknown) }
        return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
      }
      do {
        let time = try git(["-1", "--format=%cI", source, "--"])
        let log = try git([
          "--max-count=" + String(limit), "--no-merges", "--format=%cI%x1f%s%x1f%b%x1e", source,
          "--", ".",
        ])
        return Self(builtAt: time, log: log)
      } catch { return .init() }
    }
  #endif
}

extension BondRegistry {
  public func versionProvider(root: URL) async -> any WebVersionProvider {
    let key = WebVersionMonitor.bond
    if let current = getProvider(key) { return current }
    let instance = await WebVersionMonitor(root: root)
    if let current = getProvider(key) { return current }
    setProvider(key, instance)
    return instance
  }
}

/// Generate companion configurations with the official Vite factory. The
/// factory resolves plugin versions, package dedupe and workspace audit rules
/// in the target application rather than in the Swift build environment.
public struct FrameworkViteConfig: Sendable {
  public enum Framework: String, Sendable { case react, vue, solid, svelte, svelteKit }
  public struct Rule: Sendable {
    public enum Strategy: String, Sendable {
      case cacheFirst = "CacheFirst"
      case cacheOnly = "CacheOnly"
      case networkFirst = "NetworkFirst"
      case networkOnly = "NetworkOnly"
      case staleWhileRevalidate = "StaleWhileRevalidate"
    }
    public let pattern: String
    public let handler: Strategy
    public let cacheName: String?
    public init(_ pattern: String, handler: Strategy, cacheName: String? = nil) throws {
      _ = try NSRegularExpression(pattern: pattern)
      self.pattern = pattern
      self.handler = handler
      self.cacheName = cacheName
    }
  }
  public let base: WebBuildConfig
  public let framework: Framework
  public var warmup: [String]?
  public var runtimeCaching: [Rule]
  public init(
    _ base: WebBuildConfig, framework: Framework, warmup: [String]? = nil,
    runtimeCaching: [Rule] = []
  ) {
    self.base = base
    self.framework = framework
    self.warmup = warmup
    self.runtimeCaching = runtimeCaching
  }
  public func module() throws -> String {
    let plugin: String
    switch framework {
    case .react: plugin = "framework from '@vitejs/plugin-react'"
    case .vue: plugin = "framework from '@vitejs/plugin-vue'"
    case .solid: plugin = "framework from 'vite-plugin-solid'"
    case .svelte: plugin = "{ svelte as framework } from '@sveltejs/vite-plugin-svelte'"
    case .svelteKit: plugin = "{ sveltekit as framework } from '@sveltejs/kit/vite'"
    }
    var options = ["plugins: [framework(), tailwindcss()]"]
    if framework == .svelteKit { options.append("svelteKit: {}") }
    if let warmup { options.append("warmup: " + (try webLiteral(warmup))) }
    if base.pwa != nil || !runtimeCaching.isEmpty {
      let settings = try webLiteral(base.pwa ?? .init())
      let rules = try runtimeCaching.map { rule -> String in
        let cache =
          try rule.cacheName.map { ", options: " + (try webLiteral(["cacheName": $0])) } ?? ""
        return "{ urlPattern: new RegExp(" + (try webLiteral(rule.pattern)) + "), handler: "
          + (try webLiteral(rule.handler.rawValue)) + cache + " }"
      }
      options.append(
        "pwa: { ..." + settings + ", runtimeCaching: [" + rules.joined(separator: ", ") + "] }")
    }
    return [
      "import { createFrameworkViteConfig } from '@molecule/app-vite-config-default'",
      "import " + plugin,
      "import tailwindcss from '@tailwindcss/vite'",
      "export default createFrameworkViteConfig(" + (try webLiteral(base.branding)) + ", { "
        + options.joined(separator: ", ") + " })",
    ].joined(separator: "\n")
  }
  public func write(to url: URL) throws {
    try module().write(to: url, atomically: true, encoding: .utf8)
  }
  public static func isMoleculePackageScript(_ file: String) -> Bool {
    let path = file.replacingOccurrences(of: "\\", with: "/")
    let parts = path.components(separatedBy: "/node_modules/")
    return parts.count > 1 && parts.last?.hasPrefix("@molecule/") == true
      && path.firstMatch(of: /\.[cm]?js$/) != nil
  }
  public static func sourceForDevelopment(_ code: String, id: String) -> String? {
    guard let file = id.split(separator: "?", maxSplits: 1).first,
      isMoleculePackageScript(String(file))
    else { return nil }
    return code.replacing(/(?m)^\/\/# sourceMappingURL=.*$/, with: "", maxReplacements: 1)
  }
  public static func glob(_ pattern: String) throws -> NSRegularExpression {
    var rest = pattern.drop(while: { $0 == "/" })
    var expression = "^"
    while let ch = rest.popFirst() {
      if ch == "*" {
        if rest.first == "*" {
          rest.removeFirst()
          if rest.first == "/" {
            rest.removeFirst()
            expression += "(?:.*/)?"
          } else {
            expression += ".*"
          }
        } else {
          expression += "[^/]*"
        }
      } else if ch == "?" {
        expression += "[^/]"
      } else if ch == "{", let end = rest.firstIndex(of: "}") {
        let alternatives = rest[..<end].split(separator: ",", omittingEmptySubsequences: false).map
        { NSRegularExpression.escapedPattern(for: String($0)) }
        expression += "(?:" + alternatives.joined(separator: "|") + ")"
        rest = rest[rest.index(after: end)...]
      } else {
        expression += NSRegularExpression.escapedPattern(for: String(ch))
      }
    }
    return try NSRegularExpression(pattern: expression + "$")
  }
  public static func svelteKitShellFiles(_ manifest: Data) throws -> Set<String> {
    struct Chunk: Decodable {
      let name: String?
      let file: String
      let isEntry: Bool?
      let css, imports, dynamicImports: [String]?
    }
    let records = try JSONDecoder().decode([String: Chunk].self, from: manifest)
    var pending = records.compactMap { $0.value.isEntry == true ? $0.key : nil }
    var seen = Set<String>()
    var files = Set<String>()
    while let key = pending.popLast() {
      guard seen.insert(key).inserted, let item = records[key] else { continue }
      files.insert(item.file)
      files.formUnion(item.css ?? [])
      pending += item.imports ?? []
      if item.name == "entry/start" { pending += item.dynamicImports ?? [] }
    }
    return files
  }
  public func precache(
    _ entries: [WebWorkerPolicy.Entry], pageLoad: Set<String>, packageGlobs: [String] = []
  ) throws -> [WebWorkerPolicy.Entry] {
    let patterns = try (packageGlobs + (base.pwa?.precache ?? [])).map { try Self.glob($0) }
    return entries.filter { entry in
      let path = entry.url
      guard !path.split(separator: "/").contains("node_modules"),
        path.firstMatch(of: /^icons\/splash-[0-9]+x[0-9]+\.svg$/) == nil
      else { return false }
      if patterns.contains(where: {
        $0.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)) != nil
      }) {
        return true
      }
      if path.hasSuffix(".wasm") { return false }
      if framework == .svelteKit {
        return !path.hasPrefix("_app/immutable/") || pageLoad.contains(path)
      }
      return path.firstMatch(of: /^assets\/.*\.(?:js|mjs|css)$/) == nil || pageLoad.contains(path)
    }
  }
}

extension WebWorkerPolicy {
  /// Generate a real injectManifest entry point, with optional notification
  /// lifecycle support. Push data never selects a URL to be opened.
  public static func template(
    scope: URL, pushNotifications: Bool = false,
    maxImageCacheEntries: Int = 50, imageCacheExtensions: [String] = []
  ) throws -> String {
    let policy = try WebWorkerPolicy(
      scope: scope, imageExtensions: ["png"] + imageCacheExtensions,
      maxEntries: maxImageCacheEntries)
    let worker = try policy.module()
    guard pushNotifications else { return worker }
    return worker + "\n" + """
      self.addEventListener('push', event => {
        let payload
        try { payload = event.data?.json() } catch { return }
        if (!payload || typeof payload.title !== 'string' || !payload.title) return
        const {title, ...options} = payload
        event.waitUntil(self.registration.showNotification(title, options))
      })
      self.addEventListener('notificationclick', event => {
        event.notification.close()
        event.waitUntil((async () => {
          const windows = await self.clients.matchAll({type: 'window'})
          const client = windows[0] ?? await self.clients.openWindow(self.registration.scope)
          if (client) await client.focus()
        })())
      })
      self.addEventListener('message', event => {
        if (event.data?.type !== 'WINDOW_FOCUSED') return
        event.waitUntil(self.registration.getNotifications().then(notes => {
          for (const note of notes) note.close()
        }))
      })
      """
  }
}

/// Native companion cache. A new manifest is never visible until every
/// precache request succeeds. Image refreshes use stale-while-revalidate and
/// a bounded LRU. Authenticated requests always bypass application caches.
public actor WebWorkerCache {
  public enum Failure: Error, Equatable {
    case invalidEntry(String)
    case unavailable(Int)
    case notInstalled
  }
  public enum Phase: Sendable { case idle, installing, waiting, active }
  private let policy: WebWorkerPolicy
  private let transport: any HTTPTransport
  public private(set) var phase: Phase = .idle
  public private(set) var clientsClaimed = false
  private var assets = [URL: HTTPResult]()
  private var pending: [URL: HTTPResult]?
  private var images = [URL: HTTPResult]()
  private var recent = [URL]()
  private var refreshes = [URL: Task<Void, Never>]()
  private var generation = UUID()
  public var imagesByRecency: [URL] { Array(recent.reversed()) }
  public init(_ policy: WebWorkerPolicy, transport: any HTTPTransport = HTTPClient()) {
    self.policy = policy
    self.transport = transport
  }
  private func cacheable(_ response: HTTPResult) -> Bool {
    let control = (response.header("Cache-Control") ?? "").lowercased()
    return response.status == 200 && response.header("Set-Cookie") == nil
      && !control.contains("private") && !control.contains("no-store")
  }
  public func install() async throws {
    generation = UUID()
    let id = generation
    phase = .installing
    pending = nil
    var candidates = [URL: HTTPResult]()
    do {
      for entry in policy.manifest {
        guard let url = URL(string: entry.url, relativeTo: policy.scope)?.absoluteURL,
          url.user == nil, url.password == nil, url.fragment == nil, candidates[url] == nil,
          case .precache = policy.route(url)
        else { throw Failure.invalidEntry(entry.url) }
        let response = try await transport.send(URLRequest(url: url))
        guard id == generation else { throw CancellationError() }
        try Task.checkCancellation()
        guard cacheable(response) else { throw Failure.unavailable(response.status) }
        candidates[url] = response
      }
      pending = candidates
      phase = .waiting
    } catch {
      if id == generation { phase = clientsClaimed ? .active : .idle }
      throw error
    }
  }
  public func activate() throws {
    guard let pending else { throw Failure.notInstalled }
    assets = pending
    self.pending = nil
    clientsClaimed = true
    phase = .active
  }
  @discardableResult public func message(type: String) throws -> Bool {
    guard type == "SKIP_WAITING", phase == .waiting else { return false }
    try activate()
    return true
  }
  private func touch(_ url: URL) {
    recent.removeAll { $0 == url }
    recent.append(url)
  }
  private func refresh(_ request: URLRequest, url: URL, maximum: Int) async throws -> HTTPResult {
    let id = generation
    let response = try await transport.send(request)
    guard id == generation, !Task.isCancelled, cacheable(response) else { return response }
    images[url] = response
    touch(url)
    while recent.count > maximum { images.removeValue(forKey: recent.removeFirst()) }
    return response
  }
  public func fetch(_ request: URLRequest, navigation: Bool = false) async throws -> HTTPResult {
    guard clientsClaimed, let url = request.url, url.user == nil, url.password == nil,
      request.value(forHTTPHeaderField: "Authorization") == nil,
      request.value(forHTTPHeaderField: "Cookie") == nil,
      request.value(forHTTPHeaderField: "Range") == nil
    else { return try await transport.send(request) }
    switch policy.route(url, navigation: navigation, method: request.httpMethod ?? "GET") {
    case .precache:
      if let cached = assets[url] { return cached }
    case .shell(let path):
      if let shell = URL(string: path, relativeTo: policy.scope)?.absoluteURL,
        let cached = assets[shell]
      {
        return cached
      }
    case .image(let maximum):
      if let cached = images[url] {
        touch(url)
        if refreshes[url] == nil {
          refreshes[url] = Task {
            _ = try? await refresh(request, url: url, maximum: maximum)
            refreshes[url] = nil
          }
        }
        return cached
      }
      return try await refresh(request, url: url, maximum: maximum)
    case .network: break
    }
    return try await transport.send(request)
  }
  public func settle() async { for task in Array(refreshes.values) { await task.value } }
  public func unregister() async {
    generation = UUID()
    clientsClaimed = false
    phase = .idle
    pending = nil
    assets.removeAll()
    images.removeAll()
    recent.removeAll()
    for task in refreshes.values { task.cancel() }
    await settle()
  }
}

/// A page can host several renderer roots. Scope registration and the reload
/// guard to its shared worker host, rather than to an individual update banner.
@MainActor public final class WebPageUpdates: WebWorkerHost {
  private final class WeakPage {
    weak var value: WebPageUpdates?
    init(_ value: WebPageUpdates) { self.value = value }
  }
  private static var pages = [ObjectIdentifier: WeakPage]()
  private let host: any WebWorkerHost
  private let monitor: WebVersionMonitor?
  public private(set) var registration: ProgressiveWebApp.Status?
  public private(set) var reloading = false
  public private(set) var stopped = false
  public private(set) var error: Error?
  private var controlled = false
  public private(set) var activating = false
  private var generation = UUID()
  private var periodic: Task<Void, Never>?
  private var joining: Task<Void, Never>?
  public static let checkInterval = Duration.seconds(300)
  public static func registerPWA(
    host: any WebWorkerHost, monitor: WebVersionMonitor? = nil, development: Bool = false,
    topLevel: Bool = true, interval: Duration? = checkInterval
  ) async -> WebPageUpdates? {
    guard !development, topLevel else { return nil }
    let id = ObjectIdentifier(host)
    if let page = pages[id]?.value, !page.stopped {
      await page.joining?.value
      return page
    }
    pages = pages.filter { $0.value.value != nil }
    let page = WebPageUpdates(host, monitor)
    pages[id] = WeakPage(page)
    let task = Task {
      do { _ = try await page.send(.register) } catch { page.error = error }
    }
    page.joining = task
    await task.value
    page.joining = nil
    if page.registration?.supported == true, !page.stopped, let interval, interval > .zero {
      page.periodic = Task { [weak page] in
        while !Task.isCancelled {
          do { try await Task.sleep(for: interval) } catch { return }
          guard let page, !page.stopped, !page.reloading else { return }
          await page.update()
        }
      }
    }
    return page
  }
  private init(_ host: any WebWorkerHost, _ monitor: WebVersionMonitor?) {
    self.host = host
    self.monitor = monitor
  }
  deinit { periodic?.cancel() }
  public func send(_ command: ProgressiveWebApp.Command) async throws -> ProgressiveWebApp.Status {
    guard !stopped else { throw CancellationError() }
    if command == .register, let registration { return registration }
    let id = generation
    let status = try await host.send(command)
    guard generation == id else { throw CancellationError() }
    registration = command == .unregister ? nil : status
    if command == .register { controlled = status.controlled }
    if command == .unregister { controlled = false }
    monitor?.workerWaiting(registration?.waiting == true)
    error = nil
    return status
  }
  public func reload() {
    guard !stopped, !reloading else { return }
    reloading = true
    activating = false
    periodic?.cancel()
    host.reload()
  }
  public func controllerChanged() {
    guard !stopped else { return }
    if controlled { reload() } else { controlled = true }
  }
  public func update() async {
    guard !reloading, registration?.supported == true else { return }
    do { _ = try await send(.update) } catch { if !stopped { self.error = error } }
  }
  public func focus() async {
    guard controlled, !reloading else { return }
    do { _ = try await send(.focus) } catch { if !stopped { self.error = error } }
  }
  public func recover() async {
    guard controlled, !reloading else { return }
    do {
      let status = try await send(.status)
      guard status.controlled, status.waiting || status.installing else { return }
      if await unregister() { reload() }
    } catch { if !stopped { self.error = error } }
  }
  @discardableResult public func unregister() async -> Bool {
    guard registration?.supported == true else { return false }
    do {
      _ = try await send(.unregister)
      periodic?.cancel()
      return true
    } catch {
      if !stopped { self.error = error }
      return false
    }
  }
  public func applyUpdate(force: Bool = false) async {
    guard !reloading, !stopped, !activating else { return }
    if registration?.waiting == true {
      activating = true
      do {
        let next = try await send(.activate)
        if !next.waiting && next.controlled { reload() }
      } catch {
        activating = false
        if !stopped { self.error = error }
      }
    } else if force || monitor?.available != nil {
      reload()
    }
  }
  public func banner() -> ProgressiveWebApp { ProgressiveWebApp(host: self, monitor: monitor) }
  public func stop() {
    stopped = true
    activating = false
    generation = UUID()
    joining?.cancel()
    periodic?.cancel()
    let id = ObjectIdentifier(host)
    if Self.pages[id]?.value === self { Self.pages[id] = nil }
  }
}
