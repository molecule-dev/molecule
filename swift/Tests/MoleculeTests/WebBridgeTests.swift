import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

@MainActor private final class TestWorker: WebWorkerHost {
  var calls: [ProgressiveWebApp.Command] = []
  var result = ProgressiveWebApp.Status(supported: true)
  var reloads = 0
  func send(_ command: ProgressiveWebApp.Command) async throws -> ProgressiveWebApp.Status {
    calls.append(command)
    return result
  }
  func reload() { reloads += 1 }
}

final class WebBridgeTests: XCTestCase {
  func testInlineStyleDOM() throws {
    let style = WebInlineStyle([
      ("marginLeft", .number(3.5)), ("lineHeight", .number(2)), ("top", .number(0)),
      ("zIndex", .number(8)), ("--MyToken", .number(6)), ("msFlex", .number(2)),
      ("WebkitLineClamp", .number(3)), ("textAlign", .text(" center ! Important  ")),
      ("ignored", .flag(true)), ("other", .absent), ("bad", .number(.nan)),
    ])
    XCTAssertEqual(
      style.css(spaced: true),
      "margin-left: 3.5px; line-height: 2; top: 0; z-index: 8; --MyToken: 6; -ms-flex: 2; -webkit-line-clamp: 3; text-align: center ! Important"
    )
    let last = try XCTUnwrap(style.declarations.last)
    XCTAssertTrue(last.important)
    XCTAssertEqual(last.value, "center")
    XCTAssertNil(WebInlineStyle([("x", .text(""))]).css())
    let cover = WebInlineStyle([("coverImage", .text("a\"\n\\b"))])
    XCTAssertEqual(
      cover.properties,
      [
        "background-image": "url(\"a\\22 \\a \\5c b\")", "background-position": "center",
        "background-size": "cover",
      ])
  }
  func testOverlayDOM() {
    let anchor = CGRect(x: 170, y: 140, width: 25, height: 10)
    let surface = CGSize(width: 90, height: 50)
    let view = CGRect(x: 0, y: 0, width: 200, height: 160)
    let result = WebOverlayStack.place(
      anchor: anchor, surface: surface, viewport: view, side: .bottom, align: .start, padding: 8,
      collision: .flipShift, scroll: CGPoint(x: 1, y: 5))
    XCTAssertEqual(result.side, .top)
    XCTAssertEqual(result.origin, CGPoint(x: 103, y: 91))
    XCTAssertEqual(
      WebOverlayStack.place(anchor: anchor, surface: surface, viewport: view, side: .right).origin,
      CGPoint(x: 199, y: 120))
    var stack = WebOverlayStack()
    XCTAssertEqual(
      stack.open(
        .init(
          "modal", kind: .modal, anchor: "launch", focus: ["a", "b"], escape: false,
          outside: .activate)), "a")
    stack.open(
      .init("panel", kind: .menu, parent: "modal", anchor: "b", focus: ["c"], outside: .start))
    stack.open(.init("notice", kind: .toast))
    XCTAssertTrue(stack.locksScroll)
    XCTAssertEqual(stack.tab(from: "c"), "a")
    XCTAssertEqual(stack.tab(from: "a", backward: true), "c")
    XCTAssertEqual(stack.escapeTarget(), "panel")
    XCTAssertNil(stack.outsideTarget(path: ["b"], phase: .start))
    XCTAssertEqual(stack.outsideTarget(path: ["other"], phase: .start), "panel")
    XCTAssertEqual(stack.close("panel"), "b")
    XCTAssertNil(stack.outsideTarget(path: [], phase: .activate))
    XCTAssertEqual(stack.outsideTarget(path: [], phase: .activate, keyboard: true), "modal")
    XCTAssertNil(stack.escapeTarget())
    XCTAssertEqual(stack.close("modal"), "launch")
    XCTAssertFalse(stack.locksScroll)
    XCTAssertEqual(stack.layers.map(\.id), ["notice"])
  }
  func testPointerEventsDOM() {
    var stream = WebPointerStream(axis: .horizontal)
    XCTAssertNil(stream.hover(true, kind: .touch))
    XCTAssertNil(stream.hover(true, kind: nil))
    XCTAssertEqual(stream.hover(true, kind: .pen), .hover(true))
    XCTAssertNil(stream.hover(true, kind: .mouse))
    XCTAssertNil(WebPointerStream.wheel(at: .zero, delta: 1, control: false))
    XCTAssertNil(WebPointerStream.wheel(at: .zero, delta: .nan, control: true))
    XCTAssertEqual(
      WebPointerStream.wheel(at: .zero, delta: -4, mode: 2, control: true),
      .wheel(at: .zero, delta: -4, mode: 2))
    XCTAssertEqual(stream.down(1, at: .zero, kind: .touch), .start(.zero))
    XCTAssertEqual(stream.move(1, to: CGPoint(x: 0, y: 9)), .cancel)
    stream.longPress = true
    XCTAssertNil(stream.down(1, at: .zero, kind: .touch, time: 2))
    XCTAssertNil(stream.advance(time: 2.49))
    XCTAssertEqual(stream.advance(time: 2.5), .start(.zero))
    XCTAssertEqual(stream.down(2, at: CGPoint(x: 10, y: 0), kind: .touch), .cancel)
    XCTAssertEqual(
      stream.move(2, to: CGPoint(x: 20, y: 0)),
      .pinch(from: .init(x: 5, y: 0), to: .init(x: 10, y: 0), factor: 2))
    XCTAssertNil(stream.down(3, at: CGPoint(x: 30, y: 0), kind: .touch))
    XCTAssertNil(stream.up(1))
    XCTAssertEqual(
      stream.move(3, to: CGPoint(x: 40, y: 0)),
      .pinch(from: .init(x: 25, y: 0), to: .init(x: 30, y: 0), factor: 2))
    XCTAssertNil(stream.up(2))
    XCTAssertEqual(
      stream.move(3, to: CGPoint(x: 42, y: 0)),
      .move(from: .init(x: 40, y: 0), to: .init(x: 42, y: 0)))
    XCTAssertEqual(stream.up(3), .end(.init(x: 42, y: 0)))
  }
  func testServiceWorkerDefault() throws {
    let scope = try XCTUnwrap(URL(string: "https://site.example/app/"))
    let policy = try WebWorkerPolicy(
      scope: scope, manifest: [.init("logo.png", revision: "abc"), .init("other.svg")],
      maxEntries: 4)
    XCTAssertEqual(policy.route(scope.appendingPathComponent("logo.png")), .precache("abc"))
    XCTAssertEqual(
      policy.route(scope.appendingPathComponent("workspace"), navigation: true),
      .shell("/app/index.html"))
    XCTAssertEqual(
      policy.route(try XCTUnwrap(URL(string: "https://site.example/_private")), navigation: true),
      .network)
    XCTAssertEqual(policy.route(scope.appendingPathComponent("app.js"), navigation: true), .network)
    XCTAssertEqual(policy.route(scope.appendingPathComponent("a.JPEG")), .image(maxEntries: 4))
    XCTAssertEqual(policy.route(scope.appendingPathComponent("a.jpg"), method: "POST"), .network)
    XCTAssertEqual(
      policy.route(try XCTUnwrap(URL(string: "https://site.example:8443/app/a.jpg"))), .network)
    XCTAssertThrowsError(try WebWorkerPolicy(scope: scope, imageExtensions: [".*"]))
    XCTAssertThrowsError(try WebWorkerPolicy(scope: scope, navigationFallback: "//other.example"))
    let module = try policy.module()
    XCTAssertTrue(module.contains(#"{"revision":null,"url":"other.svg"}"#))
    XCTAssertTrue(module.contains(#""navigationFallback":"/app/index.html""#))
    XCTAssertTrue(
      try WebWorkerPolicy(scope: scope).module().contains(
        "setupDefaultServiceWorker(self, self.__WB_MANIFEST,"))
  }
  func testViteConfigDefault() throws {
    let config = WebBuildConfig(
      name: "Demo\"\nName", description: "A web companion", brandColor: "var(--brand)",
      pwa: .init(precache: ["assets/*.wasm"]))
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString + ".mjs")
    defer { try? FileManager.default.removeItem(at: url) }
    try config.write(to: url)
    let text = try String(contentsOf: url, encoding: .utf8)
    XCTAssertEqual(
      text,
      #"""
      import { createDefaultViteConfig } from '@molecule/app-vite-config-default'
      export default createDefaultViteConfig({"APP_DESCRIPTION":"A web companion","APP_NAME":"Demo\"\nName","BRAND_COLOR":"var(--brand)"}, {"pwa":{"maximumFileSizeToCacheInBytes":10485760,"precache":["assets/*.wasm"]}})
      """#)
    XCTAssertFalse(
      try WebBuildConfig(name: "App", description: "", brandColor: "main").module().contains("pwa"))
  }
  @MainActor func testVersion() async throws {
    let root = try XCTUnwrap(URL(string: "https://site.example/app/"))
    let registry = BondRegistry()
    let monitor = WebVersionMonitor(root: root) { request in
      guard request.url?.path == "/app/version.json",
        request.value(forHTTPHeaderField: "Cache-Control") == "no-cache",
        request.cachePolicy == .reloadIgnoringLocalCacheData
      else { throw URLError(.badURL) }
      return (Data(#"{"buildId":"new","version":"2"}"#.utf8), 200)
    }
    await registry.bond(WebVersionMonitor.bond, monitor)
    let provider = try await registry.require(WebVersionMonitor.bond)
    var events: [WebVersionMonitor.Event] = []
    let token = monitor.on { events.append($0) }
    let initial = await provider.check()
    XCTAssertFalse(initial)
    XCTAssertEqual(monitor.current, .init(buildId: "new", version: "2"))
    XCTAssertNotNil(monitor.lastChecked)
    monitor.setCurrent(.init(buildId: "old", version: "2"))
    let changed = await provider.check()
    XCTAssertTrue(changed)
    XCTAssertEqual(provider.available, .init(buildId: "new", version: "2"))
    XCTAssertEqual(
      events, [.start, .complete, .start, .update(.init(buildId: "new", version: "2"))])
    monitor.off(token)
    XCTAssertEqual(monitor.apply(), .reload)
    monitor.workerWaiting(true)
    XCTAssertEqual(monitor.apply(), .skipWaiting)
    monitor.workerWaiting(false)
    monitor.dismiss()
    XCTAssertNil(monitor.apply())
    XCTAssertEqual(events.count, 4)
    let failure = WebVersionMonitor(root: root) { _ in (Data(), 503) }
    var error: String?
    _ = failure.on { if case .failure(let message) = $0 { error = message } }
    let result = await failure.check()
    XCTAssertFalse(result)
    XCTAssertTrue(try XCTUnwrap(error).contains("503"))
    XCTAssertFalse(failure.checking)
    XCTAssertNil(failure.lastChecked)
    monitor.destroy()
  }
  @MainActor func testPWADefault() async throws {
    let host = TestWorker()
    let root = try XCTUnwrap(URL(string: "https://site.example/"))
    let monitor = WebVersionMonitor(root: root, current: .init(buildTime: "2025-06-03T00:00:00Z")) {
      request in
      guard request.url?.path == "/release-notes.json", request.url?.query?.hasPrefix("t=") == true
      else { throw URLError(.badURL) }
      return (
        Data(
          #"{"entries":[{"type":"fix","time":"2025-05-01T00:00:00Z","text":"old"},{"type":"feat","time":"2025-06-04T00:00:00.123Z","text":"Offline reading"}]}"#
            .utf8), 200
      )
    }
    let app = ProgressiveWebApp(host: host, monitor: monitor)
    await app.register(development: true)
    await app.register(topLevel: false)
    XCTAssertTrue(host.calls.isEmpty)
    await app.register()
    await app.register()
    XCTAssertEqual(host.calls, [.register])
    host.result = .init(supported: true, controlled: true)
    await app.update()
    XCTAssertEqual(host.reloads, 0)
    host.result = .init(supported: true, controlled: true, waiting: true)
    await app.focus()
    XCTAssertEqual(app.phase, .prompt)
    XCTAssertEqual(app.summary, "Offline reading")
    XCTAssertEqual(app.compactSummary, "Offline reading")
    XCTAssertTrue(monitor.waiting)
    await app.apply()
    await app.apply()
    XCTAssertEqual(host.calls, [.register, .update, .focus, .activate])
    XCTAssertEqual(app.phase, .updating)
    host.result = .init(supported: true, controlled: true)
    await app.update()
    await app.update()
    XCTAssertEqual(host.reloads, 1)
    XCTAssertEqual(app.phase, .reloading)
    app.stop()
    host.result = .init(supported: false)
    await app.register()
    XCTAssertEqual(app.phase, .unsupported)
    app.stop()
    host.result = .init(supported: true, controlled: true, installing: true)
    await app.register()
    await app.recover()
    XCTAssertEqual(host.calls.last, .unregister)
    XCTAssertEqual(host.reloads, 2)
  }
}
#if canImport(WebKit) && canImport(SwiftUI)
  import SwiftUI
  import WebKit
  #if os(macOS)
    import AppKit
  #endif
  extension WebBridgeTests {
    @MainActor func testAppleWebHosts() async throws {
      #if os(macOS)
        _ = NSApplication.shared
      #endif
      let app = ProgressiveWebApp(host: TestWorker())
      _ = MoleculeWebUpdate(app).body
      _ = MoleculeWebPointerSurface(onEvent: { _ in }, content: { Text("Content") }).body
      let view = WKWebView(frame: .zero)
      let insecure = try XCTUnwrap(URL(string: "http://example.test/sw.js"))
      XCTAssertThrowsError(try WebDocumentHost(webView: view, worker: insecure))
      let secured = try XCTUnwrap(URL(string: "https://example.test/sw.js"))
      XCTAssertTrue(try WebDocumentHost(webView: view, worker: secured).webView === view)
    }
  }
#endif
