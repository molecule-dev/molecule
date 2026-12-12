import Foundation
import MoleculeCore

/// Protocol v2 of @molecule/app-e2e-fixtures-default/runtime, installed by the preview plugin
/// or by the Playwright host. Arguments remain JSON data, including selectors and user input.
public struct E2EText: Sendable {
  let argument: SocketValue
  public init(_ value: String, exact: Bool = false, ignoreCase: Bool = false) {
    argument = .object([
      "s": .string(value), "exact": .bool(exact), "ignoreCase": .bool(ignoreCase),
    ])
  }
  public init(pattern: String, flags: String = "") {
    argument = .object(["re": .object(["source": .string(pattern), "flags": .string(flags)])])
  }
}

struct FixtureReply: Decodable, Sendable {
  let ok, retry, strict, pass: Bool?
  let count: Int?
  let error: String?
  let value: SocketValue?
  let values: [String]?
  func decode<T: Decodable>(_ type: T.Type) throws -> T {
    try JSONDecoder().decode(type, from: JSONEncoder().encode(value ?? .null))
  }
}

extension E2EPage {
  func runtime(
    _ fn: String, _ args: [SocketValue], subject: String, timeout: Int? = nil, negated: Bool = false
  ) async throws -> FixtureReply {
    let source = """
      async query => {
        if(globalThis.__molE2E?.version!==2){
          if(typeof globalThis.__molInstallFixtures==='function')globalThis.__molInstallFixtures();
          else{
            const script=[...document.scripts].find(s=>s.src&&new URL(s.src).origin===location.origin&&new URL(s.src).pathname.endsWith('/__mol/e2e-runtime.js'));
            if(script)await new Promise((resolve,reject)=>{
              const tag=document.createElement('script');
              tag.src=script.src;
              tag.nonce=script.nonce;
              tag.integrity=script.integrity;
              tag.onload=resolve;
              tag.onerror=()=>reject(Error('Failed to reinstall preview runtime'));
              document.head.appendChild(tag);
            })
          }
        }
        const runtime=globalThis.__molE2E;
        if (runtime?.version!==2) throw Error('Install @molecule/app-e2e-fixtures-default/runtime v2 for this document');
        return runtime.call(query);
      }
      """
    let payload = try JSONEncoder().encode(
      SocketValue.object(["fn": .string(fn), "args": .array(args)]))
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(timeout ?? actionTimeout))
    var delay = 25
    repeat {
      try Task.checkCancellation()
      let result = try await evaluate(source, as: FixtureReply.self, argument: payload)
      if result.strict == true { throw E2EFailure.strictMode(subject, result.count ?? 0) }
      if result.retry != true {
        if result.ok == false || result.error != nil {
          throw E2EFailure.remote(result.error ?? subject)
        }
        if fn != "probe" { return result }
        guard let passed = result.pass else { throw E2EFailure.invalidResponse }
        if passed != negated { return result }
      }
      if ContinuousClock.now >= deadline { break }
      try await Task.sleep(for: .milliseconds(delay))
      delay = min(delay * 2, 250)
    } while true
    throw E2EFailure.timeout(subject)
  }
  nonisolated public func locator(_ selector: String) -> E2ELocator {
    E2ELocator(self).locator(selector)
  }
  nonisolated public func getByRole(_ role: String, name: E2EText? = nil) -> E2ELocator {
    E2ELocator(self).role(role, name: name)
  }
  nonisolated public func getByText(_ value: E2EText) -> E2ELocator {
    E2ELocator(self).matching(.text, value)
  }
  nonisolated public func getByTestID(_ value: String, attribute: String = "data-testid")
    -> E2ELocator
  { E2ELocator(self).testID(value, attribute: attribute) }
  public func title() async throws -> String {
    try await evaluate("() => document.title", as: String.self)
  }
  public func content() async throws -> String {
    try await evaluate("() => document.documentElement.outerHTML", as: String.self)
  }
  public func waitForFunction(_ source: String, argument: Data? = nil, timeout: Int? = nil)
    async throws
  {
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(timeout ?? actionTimeout))
    repeat {
      if try await evaluate(source, as: Bool.self, argument: argument) { return }
      try await Task.sleep(for: .milliseconds(50))
    } while ContinuousClock.now < deadline
    throw E2EFailure.timeout("waitForFunction")
  }
  public func waitForURL(_ value: String, timeout: Int? = nil) async throws {
    try await waitForFunction(
      """
      value=>{
        const target=new URL(value,location.href);
        const trim=s=>s.endsWith('/')?s.slice(0,-1):s;
        return trim(location.href)===trim(target.href) ||
          (!target.search&&!target.hash&&location.origin===target.origin&&trim(location.pathname)===trim(target.pathname));
      }
      """,
      argument: JSONEncoder().encode(value), timeout: timeout ?? navigationTimeout)
  }
  public enum KeyAction: String, Sendable { case press, type, insertText, down, up }
  public enum PointerAction: String, Sendable { case click, dblclick, move, down, up, wheel }
  public func keyboard(_ action: KeyAction, _ text: String) async throws {
    _ = try await runtime(
      "keyboard", [.string(action.rawValue), .string(text)], subject: "keyboard." + action.rawValue)
  }
  public func mouse(_ action: PointerAction, x: Double = 0, y: Double = 0) async throws {
    _ = try await runtime(
      "mouse", [.string(action.rawValue), .number(x), .number(y)],
      subject: "mouse." + action.rawValue)
  }
  public struct Response: Decodable, Sendable {
    public let status: Int
    public let statusText, url, text: String
    public let ok: Bool
    public let headers: [[String]]
    public func json<T: Decodable>(_ type: T.Type) throws -> T {
      try JSONDecoder().decode(type, from: Data(text.utf8))
    }
  }
  public enum Method: String, Sendable {
    case get = "GET"
    case post = "POST"
    case put = "PUT"
    case patch = "PATCH"
    case delete = "DELETE"
  }
  public func request(
    _ method: Method, _ path: String, headers: [String: String] = [:], data: SocketValue? = nil
  ) async throws -> Response {
    var options: [String: SocketValue] = [
      "method": .string(method.rawValue), "headers": .object(headers.mapValues(SocketValue.string)),
    ]
    options["data"] = data
    return try await runtime("fetch", [.string(path), .object(options)], subject: "request").decode(
      Response.self)
  }
}

public struct E2ELocator: Sendable {
  let page: E2EPage
  let steps: [SocketValue]
  public init(_ page: E2EPage) {
    self.page = page
    steps = []
  }
  private init(_ page: E2EPage, _ steps: [SocketValue]) {
    self.page = page
    self.steps = steps
  }
  func append(_ step: [String: SocketValue]) -> Self {
    .init(page, steps + [.object(step)])
  }
  public func locator(_ selector: String) -> Self {
    append(["k": .string("raw"), "sel": .string(selector)])
  }
  public func role(
    _ role: String, name: E2EText? = nil, level: Int? = nil, checked: Bool? = nil,
    pressed: Bool? = nil, expanded: Bool? = nil, selected: Bool? = nil, disabled: Bool? = nil,
    includeHidden: Bool = false
  ) -> Self {
    var step: [String: SocketValue] = [
      "k": .string("role"), "role": .string(role), "includeHidden": .bool(includeHidden),
    ]
    step["name"] = name?.argument
    step["level"] = level.map { .integer(Int64($0)) }
    step["checked"] = checked.map(SocketValue.bool)
    step["pressed"] = pressed.map(SocketValue.bool)
    step["expanded"] = expanded.map(SocketValue.bool)
    step["selected"] = selected.map(SocketValue.bool)
    step["disabled"] = disabled.map(SocketValue.bool)
    return append(step)
  }
  public enum Match: String, Sendable { case text, label, placeholder, title, alt }
  public func matching(_ kind: Match, _ value: E2EText) -> Self {
    append(["k": .string(kind.rawValue), "m": value.argument])
  }
  public func testID(_ value: String, attribute: String = "data-testid") -> Self {
    append([
      "k": .string("testid"), "attr": .string(attribute), "m": E2EText(value, exact: true).argument,
    ])
  }
  public func filter(
    text: E2EText? = nil, excluding: E2EText? = nil, has: Self? = nil, hasNot: Self? = nil,
    visible: Bool = false
  ) -> Self {
    var step: [String: SocketValue] = ["k": .string("filter")]
    step["hasText"] = text?.argument
    step["hasNotText"] = excluding?.argument
    step["has"] = has.map { .array($0.steps) }
    step["hasNot"] = hasNot.map { .array($0.steps) }
    return visible ? append(step).append(["k": .string("visible")]) : append(step)
  }
  public func nth(_ i: Int) -> Self { append(["k": .string("nth"), "i": .integer(Int64(i))]) }
  public var first: Self { nth(0) }
  public var last: Self { nth(-1) }
  public enum Action: String, Sendable {
    case click, dblclick, hover, tap, fill, clear, type, press, check, uncheck, setChecked,
      selectOption, focus, blur, dispatchEvent, scrollIntoViewIfNeeded
  }
  @discardableResult public func act(
    _ action: Action, options: [String: SocketValue] = [:], timeout: Int? = nil
  ) async throws -> [String] {
    try await page.runtime(
      "act", [.array(steps), .string(action.rawValue), .object(options)], subject: action.rawValue,
      timeout: timeout
    ).values ?? []
  }
  public func click() async throws { try await act(.click) }
  public func fill(_ value: String) async throws {
    try await act(.fill, options: ["value": .string(value)])
  }
  public func press(_ key: String) async throws {
    try await act(.press, options: ["key": .string(key)])
  }
  public func check(_ enabled: Bool = true) async throws {
    try await act(.setChecked, options: ["checked": .bool(enabled)])
  }
  public func select(_ values: [String]) async throws -> [String] {
    try await act(.selectOption, options: ["values": .array(values.map(SocketValue.string))])
  }
  public enum Read: String, Sendable {
    case textContent, innerText, innerHTML, inputValue, getAttribute, isVisible, isHidden,
      isEnabled, isDisabled, isEditable, isChecked, boundingBox, ariaSnapshot
  }
  public func read<T: Decodable & Sendable>(_ what: Read, as type: T.Type, args: [SocketValue] = [])
    async throws -> T
  {
    try await page.runtime(
      "read", [.array(steps), .string(what.rawValue), .array(args)], subject: what.rawValue
    ).decode(type)
  }
  public func count() async throws -> Int {
    try await page.runtime("readAll", [.array(steps), .string("count")], subject: "count").decode(
      Int.self)
  }
  public func all() async throws -> [Self] {
    let count = try await count()
    return (0..<max(0, count)).map { nth($0) }
  }
  public func texts(inner: Bool = false) async throws -> [String] {
    try await page.runtime(
      "readAll", [.array(steps), .string(inner ? "allInnerTexts" : "allTextContents")],
      subject: "texts"
    ).decode([String].self)
  }
  public func evaluate<T: Decodable & Sendable>(
    _ source: String, as type: T.Type, argument: SocketValue = .null, all: Bool = false
  ) async throws -> T {
    try await page.runtime(
      all ? "evalAll" : "evalOn", [.array(steps), .string(source), argument], subject: "evaluate"
    ).decode(type)
  }
  public enum Visibility: String, Sendable { case visible, hidden, attached, detached }
  public func waitFor(_ state: Visibility, timeout: Int? = nil) async throws {
    _ = try await page.runtime(
      "waitFor", [.array(steps), .string(state.rawValue)], subject: state.rawValue, timeout: timeout
    )
  }
  public enum Matcher: String, Sendable {
    case toBeVisible, toBeHidden, toBeAttached, toHaveCount, toHaveText, toContainText,
      toHaveAttribute, toHaveClass, toContainClass, toHaveCSS, toHaveValue, toHaveValues, toHaveId,
      toHaveJSProperty, toBeChecked, toBeEnabled, toBeDisabled, toBeEditable, toBeEmpty,
      toBeFocused, toBeInViewport, toHaveAccessibleName, toHaveRole
  }
  public func expect(
    _ matcher: Matcher, text: E2EText? = nil, arguments: [String: SocketValue] = [:],
    negated: Bool = false, timeout: Int = 5000
  ) async throws {
    var options = arguments
    if let text { options["expected"] = text.argument }
    _ = try await page.runtime(
      "probe", [.array(steps), .string(matcher.rawValue), .object(options)],
      subject: matcher.rawValue, timeout: timeout, negated: negated)
  }
}

/// Only assertion timeouts can be deferred. Transport and strictness failures always interrupt the test.
public actor E2EAssertions {
  public struct Report: Error, Equatable, LocalizedError {
    public let failures: [String]
    public var errorDescription: String? { failures.joined(separator: "\n") }
  }
  public let timeout: Int
  public let soft: Bool
  private var failures: [String] = []
  public init(timeout: Int = 5000, soft: Bool = false) {
    self.timeout = max(0, timeout)
    self.soft = soft
  }
  private func check(_ message: String?, operation: @Sendable () async throws -> Void) async throws
  {
    do { try await operation() } catch E2EFailure.timeout(let action) where soft {
      failures.append(message ?? E2EFailure.timeout(action).localizedDescription)
    }
  }
  public func expect(
    _ locator: E2ELocator, _ matcher: E2ELocator.Matcher, text: E2EText? = nil,
    arguments: [String: SocketValue] = [:], negated: Bool = false, message: String? = nil
  ) async throws {
    try await check(message) {
      try await locator.expect(
        matcher, text: text, arguments: arguments, negated: negated, timeout: self.timeout)
    }
  }
  public enum PageProperty: String, Sendable { case title, url }
  public func expect(
    _ page: E2EPage, _ property: PageProperty, text: E2EText, negated: Bool = false,
    message: String? = nil
  ) async throws {
    let source = """
      ({property,expected,negated}) => {
        const actual = property === 'url' ? location.href : document.title;
        const normalize = value => expected.ignoreCase ? value.toLowerCase() : value;
        const matches = expected.re ? new RegExp(expected.re.source,expected.re.flags).test(actual)
          : expected.exact ? normalize(actual) === normalize(expected.s)
          : normalize(actual).includes(normalize(expected.s));
        return matches !== negated;
      }
      """
    let payload = try JSONEncoder().encode(
      SocketValue.object([
        "property": .string(property.rawValue), "expected": text.argument,
        "negated": .bool(negated),
      ]))
    try await check(message ?? property.rawValue) {
      try await page.waitForFunction(source, argument: payload, timeout: self.timeout)
    }
  }
  public func verify() throws {
    if !failures.isEmpty { throw Report(failures: failures) }
  }
}

extension E2EFixtures {
  public func run<Result: Sendable>(
    _ page: E2EPage, timeout: Int = 5000, soft: Bool,
    body: @Sendable (E2EPage, E2EAssertions) async throws -> Result
  ) async throws -> Result {
    let assertions = E2EAssertions(timeout: timeout, soft: soft)
    return try await run(page) { page in
      let result = try await body(page, assertions)
      try await assertions.verify()
      return result
    }
  }
}
