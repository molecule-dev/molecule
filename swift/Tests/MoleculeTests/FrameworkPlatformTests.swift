import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

@MainActor private final class StartupProbe {
  var calls: [SocketValue] = []
  var continuation: CheckedContinuation<Void, Never>?
  var receiving = false
  var session: FrameworkPlatform?
  func record(_ name: String, _ args: [SocketValue] = []) {
    calls.append(.object(["name": .string(name), "args": .array(args)]))
  }
  var snapshot: SocketValue {
    guard let session else { return .null }
    return .object([
      "deviceReady": .bool(session.deviceReady), "pushReady": .bool(session.pushReady),
      "ready": .bool(session.ready),
      "error": session.error.map { .string($0.localizedDescription) } ?? .null,
      "initialize": .string("[method]"),
    ])
  }
}

@MainActor final class FrameworkPlatformTests: XCTestCase {
  private func compare(_ renderer: FrameworkHooks.Renderer) async throws {
    let source = try loadBindingReference()
    let names = try XCTUnwrap(source.cases["useCapacitorApp"]?.keys)
    XCTAssertEqual(names.count, 12)
    let context = try FrameworkContext(
      AppRuntime(
        baseURL: XCTUnwrap(URL(string: "https://native.example/api")), storage: MemoryStorage(),
        credentials: MemoryStorage()))
    await context.provide(ThemeProvider.bond, ThemeProvider())
    await context.provide(AppRuntime.routerKey, context.runtime.router)
    await context.provide(LocaleController.bond, context.runtime.locale)
    for name in names.sorted() {
      let probe = StartupProbe()
      let pending = name.contains("pending")
      let link =
        name.hasPrefix("deep links") || name.contains("launch-info")
        || name.contains("deep-link subscription")
      var options = FrameworkPlatform.Options()
      if name.contains("push") {
        options.registerPush = {
          probe.record("push.register", [.null])
          if pending { await withCheckedContinuation { probe.continuation = $0 } }
          if name.contains("failed") {
            throw NSError(
              domain: "native", code: 1, userInfo: [NSLocalizedDescriptionKey: "Push unavailable"])
          }
        }
      }
      if name.contains("onReady") || name.hasPrefix("push notifications") {
        options.onReady = { probe.record("ready") }
      }
      options.warn = { message, error in
        probe.record(
          "logger.warn",
          [
            .string(""), .string(message),
            .object(["$error": .string(error.localizedDescription), "name": .string("Error")]),
          ])
      }
      options.subscribe = { _ in
        probe.record("lifecycle.onUrlOpen")
        probe.receiving = true
        return { probe.receiving = false }
      }
      options.launch = {
        probe.record("lifecycle.getLaunchInfo")
        if name.contains("failed") {
          throw NSError(
            domain: "native", code: 2, userInfo: [NSLocalizedDescriptionKey: "no launcher"])
        }
        return URL(
          string: name.hasPrefix("unmount") ? "https://app.local/x" : "https://app.local/deep/path")
      }
      if link {
        options.onLink = { url in probe.record("deepLink", [.string(url.absoluteString)]) }
      }
      if name.contains("native device-ready") {
        options.deviceReady = { await Task.yield() }
      }
      typealias Step = @MainActor (FrameworkHooks) async throws -> SocketValue
      let configured = options
      var steps: [Step] = [
        { hooks in
          let session = try await hooks.useCapacitorApp(configured)
          probe.session = session
          if pending {
            let limit = ContinuousClock.now.advanced(by: .seconds(5))
            while probe.continuation == nil && ContinuousClock.now < limit { await Task.yield() }
            XCTAssertNotNil(probe.continuation)
          } else {
            await session.settle()
          }
          return probe.snapshot
        }
      ]
      if name.hasPrefix("unmount") {
        steps.append { hooks in
          await hooks.unmount()
          return .null
        }
      }
      if pending {
        steps.append { _ in
          probe.continuation?.resume()
          probe.continuation = nil
          await probe.session?.settle()
          return probe.snapshot
        }
      }
      if name.hasPrefix("initialize") {
        steps.append { _ in
          try await probe.session?.initialize()
          probe.record("=> initialize", [.object(["resolved": .null])])
          return probe.snapshot
        }
      }
      try await source.verifyValue(
        "useCapacitorApp", name, renderer: renderer, context: context,
        fields: [
          "ready": "value", "deviceReady": "value", "pushReady": "value", "error": "value",
          "initialize": "method",
        ],
        listeners: { link ? ["native.lifecycle.urlOpen": probe.receiving ? 1 : 0] : [:] },
        steps: steps, calls: { probe.calls })
      XCTAssertFalse(probe.receiving)
      probe.session = nil
    }
  }
  func testReactStartup() async throws { try await compare(.react) }
  func testReactNativeStartup() async throws { try await compare(.reactNative) }
  func testAngularStartup() async throws { try await compare(.angular) }
  func testVueStartup() async throws { try await compare(.vue) }
  func testSolidStartup() async throws { try await compare(.solid) }
  func testSvelteStartup() async throws { try await compare(.svelte) }
}
