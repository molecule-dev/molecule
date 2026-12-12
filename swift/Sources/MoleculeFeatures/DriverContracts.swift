import Foundation
import MoleculeCore

extension E2EPage {
  private func browserData(_ op: String, options: [String: SocketValue] = [:]) async throws -> Data
  {
    let encoded = try await playwrightCommand(op, options: options, as: String.self)
    guard let bytes = Data(base64Encoded: encoded), !bytes.isEmpty else {
      throw E2EFailure.invalidResponse
    }
    return bytes
  }

  /// Page artifacts are returned in memory. The runner owns their retention.
  public enum ImageFormat: String, Sendable { case png, jpeg }
  public func screenshot(
    _ format: ImageFormat = .png, fullPage: Bool = false, omitBackground: Bool = false
  ) async throws -> Data {
    try await browserData(
      "screenshot",
      options: [
        "type": .string(format.rawValue), "fullPage": .bool(fullPage),
        "omitBackground": .bool(omitBackground),
      ])
  }
  public func startTracing(
    screenshots: Bool = false, snapshots: Bool = false, sources: Bool = false
  ) async throws {
    _ = try await playwrightCommand(
      "traceStart",
      options: [
        "screenshots": .bool(screenshots), "snapshots": .bool(snapshots), "sources": .bool(sources),
      ], as: Bool.self)
  }
  public func stopTracing() async throws -> Data { try await browserData("traceStop") }
  /// Video is finalized by closing the browser context. Call instead of close().
  public func finishVideo() async throws -> Data {
    do {
      let video = try await browserData("video")
      await close()
      return video
    } catch {
      await close()
      throw error
    }
  }
  /// Match an exact same-origin URL. Other resources continue normally.
  public func intercept(
    _ path: String, status: Int = 200, headers: [String: String] = [:], body: Data
  ) async throws {
    guard (200...599).contains(status) else { throw E2EFailure.unsupported("Invalid route status") }
    _ = try await playwrightCommand(
      "route",
      options: [
        "path": .string(path), "status": .integer(Int64(status)),
        "headers": .object(headers.mapValues(SocketValue.string)),
        "data": .string(body.base64EncodedString()),
      ], as: Bool.self)
  }
  public func unroute(_ path: String) async throws {
    _ = try await playwrightCommand("unroute", options: ["path": .string(path)], as: Bool.self)
  }

  public enum LoadState: Sendable { case domContentLoaded, load, networkIdle }
  public func waitForLoadState(_ state: LoadState = .load, timeout: Int? = nil) async throws {
    try await waitForFunction(
      state == .domContentLoaded
        ? "()=>document.readyState!=='loading'" : "()=>document.readyState==='complete'",
      timeout: timeout ?? navigationTimeout)
    // The preview contract models networkidle with a short quiet period.
    if state == .networkIdle { try await Task.sleep(for: .milliseconds(500)) }
  }
  public func waitForURL(timeout: Int? = nil, matching predicate: @Sendable (URL) -> Bool)
    async throws
  {
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(timeout ?? navigationTimeout))
    repeat {
      let href = try await evaluate("()=>location.href", as: String.self)
      if let current = URL(string: href), predicate(current) { return }
      if ContinuousClock.now >= deadline { break }
      try await Task.sleep(for: .milliseconds(50))
    } while true
    throw E2EFailure.timeout("waitForURL")
  }

  /// Return the first truthy, JSON-serializable result of a page function.
  public func waitForValue<T: Decodable & Sendable>(
    _ source: String, as type: T.Type, argument: SocketValue = .null, polling: Int = 100,
    timeout: Int? = nil
  ) async throws -> T {
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(timeout ?? actionTimeout))
    repeat {
      let reply = try await runtime(
        "eval", [.string(source), argument], subject: "waitForFunction")
      switch reply.value {
      case .none, .null, .bool(false), .integer(0), .number(0), .string(""): break
      default: return try reply.decode(type)
      }
      if ContinuousClock.now >= deadline { break }
      try await Task.sleep(for: .milliseconds(max(1, polling)))
    } while true
    throw E2EFailure.timeout("waitForFunction")
  }
  @discardableResult public func waitForSelector(
    _ css: String, state: E2ELocator.Visibility = .visible, timeout: Int? = nil
  ) async throws -> E2ELocator {
    let item = locator(css)
    try await item.waitFor(state, timeout: timeout)
    return item
  }
  public func addStyleTag(_ content: String) async throws {
    _ = try await runtime(
      "addTag", [.string("style"), .object(["content": .string(content)])], subject: "addStyleTag")
  }
  public func addScriptTag(_ content: String, module: Bool = false) async throws {
    _ = try await runtime(
      "addTag",
      [
        .string("script"),
        .object([
          "content": .string(content), "type": .string(module ? "module" : "text/javascript"),
        ]),
      ], subject: "addScriptTag")
  }
  public func viewportSize() async throws -> E2EViewport {
    try await evaluate("()=>({width:innerWidth,height:innerHeight})", as: E2EViewport.self)
  }
  public enum ScrollTarget: Sendable {
    case top, bottom
    case point(x: Double, y: Double)
    case element(String, block: Alignment = .center)
    public enum Alignment: String, Sendable { case start, center, end, nearest }
  }
  public func scroll(_ target: ScrollTarget) async throws {
    let args: [String: SocketValue] =
      switch target {
      case .top: ["to": .string("top")]
      case .bottom: ["to": .string("bottom")]
      case .point(let x, let y): ["x": .number(x), "y": .number(y)]
      case .element(let selector, let block):
        ["selector": .string(selector), "block": .string(block.rawValue)]
      }
    _ = try await runtime("scroll", [.object(args)], subject: "scroll")
  }
  nonisolated public func getByLabel(_ text: E2EText) -> E2ELocator {
    E2ELocator(self).matching(.label, text)
  }
  nonisolated public func getByTitle(_ text: E2EText) -> E2ELocator {
    E2ELocator(self).matching(.title, text)
  }
  nonisolated public func getByAltText(_ text: E2EText) -> E2ELocator {
    E2ELocator(self).matching(.alt, text)
  }
  nonisolated public func getByPlaceholder(_ text: E2EText) -> E2ELocator {
    E2ELocator(self).matching(.placeholder, text)
  }
  nonisolated public func getByTestID(_ text: E2EText, attribute: String = "data-testid")
    -> E2ELocator
  {
    E2ELocator(self).append([
      "k": .string("testid"), "attr": .string(attribute), "m": text.argument,
    ])
  }
}

extension E2ELocator {
  public enum Selection: Sendable {
    case value(String)
    case label(String)
    case index(Int)
    var encoded: SocketValue {
      switch self {
      case .value(let value): .object(["value": .string(value)])
      case .label(let name): .object(["label": .string(name)])
      case .index(let i): .object(["index": .integer(Int64(i))])
      }
    }
  }
  public func selectOptions(_ options: [Selection]) async throws -> [String] {
    try await act(.selectOption, options: ["values": .array(options.map(\.encoded))])
  }
  public func dispatch(_ type: String, properties: [String: SocketValue] = [:]) async throws {
    try await act(.dispatchEvent, options: ["type": .string(type), "init": .object(properties)])
  }
  public func ariaSnapshot() async throws -> String {
    try await read(.ariaSnapshot, as: String.self)
  }
  public func expectTexts(
    _ texts: [E2EText], containing: Bool = false, inner: Bool = false, negated: Bool = false,
    timeout: Int = 5000
  ) async throws {
    try await expect(
      containing ? .toContainText : .toHaveText,
      arguments: ["expected": .array(texts.map(\.argument)), "useInnerText": .bool(inner)],
      negated: negated, timeout: timeout)
  }
  public func expectValues(_ values: [E2EText], negated: Bool = false, timeout: Int = 5000)
    async throws
  {
    try await expect(
      .toHaveValues, arguments: ["expected": .array(values.map(\.argument))], negated: negated,
      timeout: timeout)
  }
  public func expectRole(_ role: String, negated: Bool = false, timeout: Int = 5000) async throws {
    try await expect(
      .toHaveRole, arguments: ["expected": .string(role)], negated: negated, timeout: timeout)
  }
}

extension E2EPage.Response {
  public var body: Data { Data(text.utf8) }
  public func header(_ name: String) -> String? {
    headers.first { $0.count == 2 && $0[0].lowercased() == name.lowercased() }?.last
  }
}
