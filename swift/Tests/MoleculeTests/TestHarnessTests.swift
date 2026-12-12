import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

/// A deterministic peer at the JSON frame boundary. It answers only the requests used below.
private actor HarnessPeer: Realtime, E2EChannel {
  private var backlog: [Data] = []
  private var receiveNext: CheckedContinuation<Data, Error>?
  private(set) var endpoint: URL?
  private(set) var closes = 0
  private(set) var commands: [String] = []
  private(set) var launch: PlaywrightProvider.Launch?
  private var polls = 0
  private var rejectNext = false
  private var noPeers = false
  private(set) var runtimeFrames: [Data] = []
  func disconnectOnce() { rejectNext = true }
  func setEmpty(_ value: Bool) { noPeers = value }
  func opened(_ launch: PlaywrightProvider.Launch) { self.launch = launch }
  func connect(_ url: URL) { endpoint = url }
  func receive() async throws -> Data {
    if !backlog.isEmpty { return backlog.removeFirst() }
    guard closes == 0 else { throw E2EFailure.closed }
    return try await withCheckedThrowingContinuation { receiveNext = $0 }
  }
  func close() {
    closes += 1
    receiveNext?.resume(throwing: E2EFailure.closed)
    receiveNext = nil
  }
  private func emit(_ body: [String: Any]) throws {
    let frame = try JSONSerialization.data(withJSONObject: body)
    if let next = receiveNext {
      receiveNext = nil
      next.resume(returning: frame)
    } else {
      backlog.append(frame)
    }
  }
  func send(_ frame: String) throws {
    guard let message = try JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any],
      let id = message["id"] as? String
    else { throw E2EFailure.invalidResponse }
    if message["op"] as? String == "list" {
      let pages: [[String: Any]] = [
        ["id": "hidden", "href": "http://localhost:3000/private", "hidden": true, "lastSeen": 3],
        ["id": "active", "href": "http://localhost:3000/", "hidden": false, "lastSeen": 2],
        ["id": "old", "href": "http://localhost:3000/old", "hidden": false, "lastSeen": 1],
      ]
      try emit(["id": id, "ok": true, "value": noPeers ? [] : pages])
      return
    }
    guard message["op"] as? String == "cmd", let selected = message["pageId"] as? String,
      let cmd = message["cmd"] as? [String: Any], let op = cmd["op"] as? String
    else { throw E2EFailure.invalidResponse }
    commands.append(op)
    if rejectNext {
      rejectNext = false
      try emit(["id": id, "noPage": true, "ok": false])
      return
    }
    var reply: [String: Any] = ["id": id, "pageId": selected, "ok": true]
    switch op {
    case "viewport":
      guard let w = cmd["width"] as? Int, let h = cmd["height"] as? Int else {
        throw E2EFailure.invalidResponse
      }
      reply["value"] = ["width": w, "height": h]
    case "goto":
      guard let href = cmd["url"] as? String else { throw E2EFailure.invalidResponse }
      try emit(["event": "page-closed", "pageId": selected])
      try emit(["event": "page-hello", "pageId": "replacement", "href": href])
    case "history":
      guard let delta = cmd["delta"] as? Int else { throw E2EFailure.invalidResponse }
      try emit(["event": "navigated", "pageId": selected, "href": "http://localhost:3000/\(delta)"])
    case "evaluate":
      guard let source = cmd["source"] as? String else { throw E2EFailure.invalidResponse }
      if source.contains("__molStopReplay") {
        let events: [[String: Any]] = [
          ["type": 4, "timestamp": 1234, "data": ["href": "https://app.example/"]]
        ]
        reply["value"] = events
        try emit(reply)
        return
      }
      if source.contains("__molE2E"), let call = cmd["arg"] as? [String: Any] {
        runtimeFrames.append(try JSONSerialization.data(withJSONObject: call))
        switch call["fn"] as? String {
        case "act": reply["value"] = runtimeFrames.count == 1 ? ["retry": true] : ["ok": true]
        case "probe": reply["value"] = ["pass": false]
        case "readAll": reply["value"] = ["ok": true, "value": 2]
        case "read": reply["value"] = ["strict": true, "count": 3]
        default: throw E2EFailure.invalidResponse
        }
        try emit(reply)
        return
      }
      switch source {
      case "() => document.readyState": reply["value"] = "complete"
      case "() => true": reply["value"] = true
      case "arg => arg": reply["value"] = cmd["arg"]
      case "() => fail()":
        reply["ok"] = false
        reply["error"] = "missing"
      case "() => timeout()": return
      case "() => log()":
        try emit(["event": "console", "type": "error", "pageId": "other", "text": "unrelated"])
        try emit(["event": "console", "type": "error", "pageId": selected, "text": "expected 400"])
        try emit(["event": "pageerror", "pageId": selected, "message": "unexpected"])
        reply["value"] = true
      default:
        guard source.contains("document.querySelectorAll"), let selector = cmd["arg"] as? String
        else { throw E2EFailure.invalidResponse }
        polls += 1
        reply["value"] = selector == ".many" ? ["one", "two"] : polls == 1 ? [] : ["Ready"]
      }
    default: throw E2EFailure.unsupported(op)
    }
    try emit(reply)
  }
}

final class TestHarnessTests: XCTestCase {
  @MainActor func testE2E() async throws {
    let runner = E2ERunner(
      environment: ["CI": "true"], sandbox: true, installed: false, processors: 8)
    XCTAssertEqual(runner.name, "preview")
    XCTAssertEqual(runner.workers, 1)
    XCTAssertEqual(runner.maxFailures, 8)
    XCTAssertEqual(runner.timeout, 30000)
    XCTAssertFalse(runner.fullyParallel)
    XCTAssertEqual(runner.retries, 0)
    XCTAssertEqual(
      E2ERunner(environment: [:], sandbox: true, installed: true, processors: 8).workers, 2)
    let local = E2ERunner(
      environment: ["CI": "1", "PORT": "4567", "VITE_PORT": "3020"], sandbox: false,
      installed: false, processors: 8)
    XCTAssertEqual(local.workers, 4)
    XCTAssertEqual(local.retries, 2)
    XCTAssertEqual(local.timeout, 60000)
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    for name in ["app", "api"] {
      let directory = root.appendingPathComponent(name)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      try Data(#"{"scripts":{"dev":"vite"}}"#.utf8).write(
        to: directory.appendingPathComponent("package.json"))
    }
    let app = root.appendingPathComponent("app")
    XCTAssertEqual(
      local.servers(app: app).map(\.url.absoluteString),
      ["http://localhost:4567/health", "http://localhost:3020"])
    XCTAssertTrue(runner.servers(app: app).isEmpty)
    XCTAssertTrue(
      E2ERunner(environment: ["APP_BASE": "https://app.example"], sandbox: false).servers(app: app)
        .isEmpty)
    let registry = BondRegistry()
    do {
      _ = try await runner.connect(in: registry)
      XCTFail("Missing provider accepted")
    } catch let error as BondRegistry.Failure { XCTAssertEqual(error, .missing("e2e", "preview")) }
    let peer = HarnessPeer()
    await registry.bond(
      E2ERunner.provider, name: "preview",
      PreviewProvider(token: UUID().uuidString, socket: { peer }))
    let page = try await runner.connect(in: registry)
    let id = await page.pageID
    XCTAssertEqual(id, "active")
    await page.close()
  }

  @MainActor func testE2EFixturesDefault() async throws {
    let fixtures = E2EFixtures(allow: ["^expected [0-9]+$", "["])
    XCTAssertTrue(
      fixtures.unexpected([
        .init(type: "error", text: "[vite] connecting"),
        .init(type: "error", text: "service worker returned 404"),
        .init(type: "log", text: "ordinary"), .init(type: "pageerror", text: "unclosed ["),
        .init(type: "error", text: "DevTools failed to load SourceMap https://example.test/a"),
      ]).isEmpty)
    let peer = HarnessPeer()
    let page = try await E2EPage.attach(peer)
    let events = await page.events()
    do {
      try await fixtures.run(page) { page in
        try await fixtures.expectText("Ready", selector: "#status", page: page)
        _ = try await page.evaluate("() => log()", as: Bool.self)
      }
      XCTFail("Unexpected page error was ignored")
    } catch let error as E2EFailure {
      XCTAssertEqual(error, .console([.init(type: "pageerror", text: "unexpected")]))
    }
    var log: [E2EEvent] = []
    for await event in events { log.append(event) }
    XCTAssertEqual(
      log,
      [
        .console(.init(type: "error", text: "expected 400")),
        .pageError(.init(type: "pageerror", text: "unexpected")), .close,
      ])
    let closes = await peer.closes
    XCTAssertEqual(closes, 1)
    let commands = await peer.commands
    XCTAssertEqual(commands, ["evaluate", "evaluate", "evaluate", "evaluate"])
    let other = try await E2EPage.attach(HarnessPeer())
    do {
      try await fixtures.run(other) { page in
        try await fixtures.expectText("one", selector: ".many", page: page)
      }
      XCTFail("Ambiguous selector accepted")
    } catch let error as E2EFailure { XCTAssertEqual(error, .strictMode(".many", 2)) }
    let closed = await other.closed
    XCTAssertTrue(closed)
  }

  @MainActor func testE2EPlaywright() async throws {
    XCTAssertThrowsError(try PlaywrightProvider(environment: ["MOL_E2E_BROWSER": "unknown"]))
    let peer = HarnessPeer()
    let provider = try PlaywrightProvider(environment: [
      "MOL_E2E_HEADED": "1", "MOL_E2E_BROWSER": "webkit",
    ]) { launch in
      await peer.opened(launch)
      return peer
    }
    let size = E2EViewport(width: 403, height: 790)
    let page = try await provider.connect(
      .init(viewport: size, timeout: 1000, navigationTimeout: 3456))
    let launch = await peer.launch
    XCTAssertEqual(launch?.browser, .webkit)
    XCTAssertEqual(launch?.headless, false)
    XCTAssertEqual(launch?.options.viewport, size)
    XCTAssertEqual(launch?.options.navigationTimeout, 3456)
    let commands = await peer.commands
    XCTAssertEqual(commands, ["viewport"])
    let changed = try await page.viewport(.init(width: 800, height: 500))
    XCTAssertEqual(changed, .init(width: 800, height: 500))
    let input = ["payload": "Molecule \"quoted\" 🔬"]
    let result = try await page.evaluate(
      "arg => arg", as: [String: String].self, argument: JSONEncoder().encode(input))
    XCTAssertEqual(result, input)
    do {
      _ = try await page.evaluate("() => fail()", as: String.self)
      XCTFail("Remote failure ignored")
    } catch let failure as E2EFailure { XCTAssertEqual(failure, .remote("missing")) }
    await page.close()
    await page.close()
    let count = await peer.closes
    XCTAssertEqual(count, 1)
    do {
      _ = try await page.viewport(size)
      XCTFail("Closed page accepted command")
    } catch let failure as E2EFailure { XCTAssertEqual(failure, .closed) }
  }

  @MainActor func testE2EPreview() async throws {
    let peer = HarnessPeer()
    let provider = PreviewProvider(
      port: 3301, token: "a+b/&", preferred: "hidden", socket: { peer })
    let page = try await provider.connect(
      .init(baseURL: URL(string: "http://localhost:3301/site/"), timeout: 500))
    let endpoint = await peer.endpoint
    let hub = try XCTUnwrap(endpoint)
    XCTAssertEqual(hub.host, "127.0.0.1")
    XCTAssertEqual(hub.port, 3301)
    XCTAssertEqual(hub.path, "/__mol/e2e")
    let items = URLComponents(url: hub, resolvingAgainstBaseURL: false)?.queryItems
    XCTAssertEqual(items?.first(where: { $0.name == "role" })?.value, "driver")
    XCTAssertEqual(items?.first(where: { $0.name == "token" })?.value, "a+b/&")
    XCTAssertTrue(hub.absoluteString.contains("%2B"))
    let selected = await page.pageID
    XCTAssertEqual(selected, "hidden")
    try await page.navigate(.goto("login"))
    let replacement = await page.pageID
    let url = await page.url
    XCTAssertEqual(replacement, "replacement")
    XCTAssertEqual(url?.absoluteString, "http://localhost:3301/site/login")
    try await page.navigate(.back)
    let back = await page.url
    XCTAssertEqual(back?.path, "/-1")
    try await page.navigate(.forward)
    let forward = await page.url
    XCTAssertEqual(forward?.path, "/1")
    do {
      _ = try await page.evaluate("() => timeout()", as: Bool.self)
      XCTFail("Timed out request succeeded")
    } catch let failure as E2EFailure { XCTAssertEqual(failure, .timeout("page request")) }
    await page.close()
    do {
      _ = try await PreviewProvider(environment: [:], tokenDirectory: nil).connect()
      XCTFail("Missing driver credentials accepted")
    } catch let failure as E2EFailure { XCTAssertEqual(failure, .unsupported("MOL_E2E_TOKEN")) }
  }
}

extension TestHarnessTests {
  @MainActor func testFixtureLocatorRuntime() async throws {
    let peer = HarnessPeer()
    let page = try await E2EPage.attach(peer)
    let target = page.locator("form").role("textbox", name: .init("Title", exact: true)).first
    try await target.fill("Quoted \"title\" 🏔")
    let calls = await peer.runtimeFrames
    XCTAssertEqual(calls.count, 2)
    let original = try JSONDecoder().decode(SocketValue.self, from: try XCTUnwrap(calls.first))
    let retried = try JSONDecoder().decode(SocketValue.self, from: try XCTUnwrap(calls.last))
    XCTAssertEqual(original, retried)
    guard case .object(let payload) = original, case .array(let args) = payload["args"],
      case .array(let steps) = args.first
    else { return XCTFail("Missing locator chain") }
    XCTAssertEqual(payload["fn"], .string("act"))
    XCTAssertEqual(args.last, .object(["value": .string("Quoted \"title\" 🏔")]))
    XCTAssertEqual(steps.first, .object(["k": .string("raw"), "sel": .string("form")]))
    XCTAssertEqual(steps.last, .object(["k": .string("nth"), "i": .integer(0)]))
    let all = try await page.locator("li").all()
    XCTAssertEqual(all.count, 2)
    try await target.expect(.toBeEmpty, negated: true)
    do {
      try await target.expect(.toBeVisible, timeout: 0)
      XCTFail("Failed probe passed")
    } catch let failure as E2EFailure { XCTAssertEqual(failure, .timeout("toBeVisible")) }
    do {
      _ = try await page.locator("input").read(.inputValue, as: String.self)
      XCTFail("Non-unique read accepted")
    } catch let failure as E2EFailure { XCTAssertEqual(failure, .strictMode("inputValue", 3)) }
    await page.close()
  }

  @MainActor func testPreviewDiscoveryAndReconnect() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appendingPathComponent("mol-e2e-3222.json")
    let token = UUID().uuidString
    try JSONEncoder().encode(["token": token]).write(to: file)
    let peer = HarnessPeer()
    let provider = PreviewProvider(
      environment: ["MOL_E2E_PREVIEW_PORT": "5173", "VITE_PORT": "3222"], tokenDirectory: directory,
      socket: { peer })
    XCTAssertEqual(provider.candidatePorts, [5173, 3222, 3000])
    let page = try await provider.connect()
    let endpoint = await peer.endpoint
    XCTAssertEqual(endpoint?.port, 3222)
    let list = try await page.pages()
    XCTAssertEqual(list.map(\.id), ["hidden", "active", "old"])
    await peer.disconnectOnce()
    let retried = try await page.evaluate("() => true", as: Bool.self)
    XCTAssertTrue(retried)
    let commands = await peer.commands
    XCTAssertEqual(commands, ["evaluate", "evaluate"])
    await page.close()
    let empty = HarnessPeer()
    await empty.setEmpty(true)
    do {
      _ = try await PreviewProvider(
        port: 3223, token: token, connectTimeout: 150, socket: { empty }
      )
      .connect()
      XCTFail("Empty hub returned a page")
    } catch let failure as E2EFailure {
      XCTAssertEqual(failure, .noPage)
      XCTAssertTrue(failure.localizedDescription.contains("MOL_E2E_PROVIDER=playwright"))
    }
    let closes = await empty.closes
    XCTAssertEqual(closes, 1)
  }

  @MainActor func testPlaywrightLaunchOverrides() async throws {
    let peer = HarnessPeer()
    let provider = try PlaywrightProvider(
      browser: .firefox, headed: false,
      launchOptions: .init(
        executablePath: "/test/firefox", args: ["--private-window"], slowMo: 12, timeout: 4567),
      environment: ["MOL_E2E_BROWSER": "invalid", "MOL_E2E_HEADED": "1"]
    ) { launch in
      await peer.opened(launch)
      return peer
    }
    let page = try await provider.connect()
    let launch = await peer.launch
    XCTAssertEqual(launch?.browser, .firefox)
    XCTAssertEqual(launch?.headless, true)
    XCTAssertEqual(launch?.launchOptions.slowMo, 12)
    XCTAssertEqual(launch?.launchOptions.timeout, 4567)
    XCTAssertEqual(launch?.launchOptions.args, ["--private-window"])
    XCTAssertEqual(launch?.launchOptions.executablePath, "/test/firefox")
    await page.close()
  }
}

extension TestHarnessTests {
  @MainActor func testRunnerResolutionAndManagedSetup() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let environment = ["PLAYWRIGHT_BROWSERS_PATH": " " + directory.path + " ", "CI": "  "]
    let missing = E2ERunner(environment: environment, sandbox: true)
    XCTAssertEqual(missing.name, "preview")
    XCTAssertEqual(missing.browserPath, directory.path)
    XCTAssertFalse(missing.installed)
    try FileManager.default.createDirectory(
      at: directory.appendingPathComponent("chromium_headless_shell-1453"),
      withIntermediateDirectories: true)
    let available = E2ERunner(environment: environment, sandbox: true, processors: 1)
    XCTAssertTrue(available.installed)
    XCTAssertEqual(available.name, "playwright")
    XCTAssertEqual(available.workers, 1)
    let forced = E2ERunner(
      environment: ["MOL_E2E_PROVIDER": " preview ", "PLAYWRIGHT_BROWSERS_PATH": "0"],
      sandbox: false, installed: true)
    XCTAssertEqual(forced.browserPath, NSHomeDirectory() + "/.cache/ms-playwright")
    XCTAssertEqual(forced.workers, 1)
    XCTAssertEqual(forced.timeout, 60000)
    XCTAssertEqual(forced.maxFailures, 0)
    let registry = BondRegistry()
    let resolved = try await available.bindDefault(in: registry)
    XCTAssertEqual((resolved as? PlaywrightProvider)?.installArgs, ["--only-shell", "chromium"])
    let existing = try await forced.bindDefault(in: registry)
    XCTAssertEqual(existing.name, "playwright")
    await registry.unbond(E2ERunner.provider)
    let switched = try await forced.bindDefault(in: registry)
    XCTAssertEqual(switched.name, "preview")
    XCTAssertEqual(
      PlaywrightProvider.installationArguments(.chromium, headed: true, environment: [:]),
      ["--no-shell", "chromium"])
    XCTAssertEqual(
      PlaywrightProvider.installationArguments(
        .chromium, headed: false, environment: ["PWDEBUG": "1"]), ["--no-shell", "chromium"])
    XCTAssertEqual(
      PlaywrightProvider.installationArguments(.webkit, headed: false, environment: [:]), ["webkit"]
    )
    XCTAssertNil(
      PlaywrightProvider.installationArguments(
        .chromium, headed: false, environment: ["MOL_E2E_SKIP_BROWSER_INSTALL": "1"]))
    XCTAssertNil(
      PlaywrightProvider.installationArguments(
        .firefox, headed: false, options: .init(executablePath: "/test/browser"), environment: [:]))
    XCTAssertNil(
      PlaywrightProvider.installationArguments(
        .chromium, headed: true, environment: ["PW_TEST_CONNECT_WS_ENDPOINT": "ws://localhost:3000"]
      ))
  }
}

extension TestHarnessTests {
  @MainActor func testSoftAssertionScope() async throws {
    let peer = HarnessPeer()
    let page = try await E2EPage.attach(peer)
    do {
      try await E2EFixtures().run(page, timeout: 0, soft: true) { page, scope in
        let target = page.locator("form")
        try await scope.expect(target, .toBeVisible, message: "Missing form")
        try await scope.expect(target, .toBeEditable, message: "Form blocked")
        try await scope.expect(target, .toBeHidden, negated: true)
      }
      XCTFail("Soft assertions were lost")
    } catch let report as E2EAssertions.Report {
      XCTAssertEqual(report.failures, ["Missing form", "Form blocked"])
    }
    let closed = await page.closed
    XCTAssertTrue(closed)
    let hard = try await E2EPage.attach(HarnessPeer())
    do {
      try await E2EFixtures().run(hard, timeout: 0, soft: false) { page, scope in
        try await scope.expect(page.locator("button"), .toBeVisible)
        XCTFail("Hard assertion did not fail fast")
      }
    } catch let error as E2EFailure { XCTAssertEqual(error, .timeout("toBeVisible")) }
  }

  @MainActor func testReplayAttachmentContract() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let disabled = try PlaywrightProvider(replayDirectory: directory, environment: [:])
    XCTAssertNil(disabled.replayDirectory)
    let peer = HarnessPeer()
    let provider = try PlaywrightProvider(
      replayDirectory: directory,
      environment: ["MOL_E2E_RRWEB": "1", "MOL_E2E_RRWEB_SCRIPT": "/local/rrweb.js"]
    ) { spec in
      await peer.opened(spec)
      return peer
    }
    let page = try await provider.connect()
    let launch = await peer.launch
    XCTAssertEqual(launch?.recordReplay, true)
    XCTAssertEqual(launch?.recorderPath, "/local/rrweb.js")
    do {
      try await E2EFixtures().run(page) { _ in throw E2EFailure.remote("body failed") }
      XCTFail("Teardown masked a failing test")
    } catch let error as E2EFailure { XCTAssertEqual(error, .remote("body failed")) }
    let attachment = await page.replayAttachment
    let path = try XCTUnwrap(attachment)
    XCTAssertEqual(path.lastPathComponent, "rrweb-events.json")
    let events = try JSONDecoder().decode([SocketValue].self, from: Data(contentsOf: path))
    XCTAssertEqual(
      events,
      [
        .object([
          "type": .integer(4), "timestamp": .integer(1234),
          "data": .object(["href": .string("https://app.example/")]),
        ])
      ])
    let attributes = try FileManager.default.attributesOfItem(atPath: path.path)
    XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
    let closed = await page.closed
    XCTAssertTrue(closed)
  }
}
