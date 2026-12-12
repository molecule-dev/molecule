import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

@MainActor private final class InputStreamHost<Event: Sendable> {
  typealias Subscription = HandsetSubscription<Event>
  var releaseCount = 0
  var receive: Subscription.Callback?
  func register(_ callback: @escaping Subscription.Callback) async throws -> Subscription.Stop {
    receive = callback
    return { self.releaseCount += 1 }
  }
}

private actor Probe: HTTPTransport {
  private(set) var requests: [URLRequest] = []
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    if requests.count == 3 { throw URLError(.timedOut) }
    return HTTPResult(status: requests.count == 1 ? 204 : 503, data: Data())
  }
}

final class HandsetContractTests: XCTestCase {
  @MainActor func testKeyboardEvents() async throws {
    let source = InputStreamHost<KeyboardSession.Frame>()
    let native = InputStreamHost<KeyboardSession.Frame>()
    var dismisses = 0
    let rn = ReactNativeKeyboard(screen: 800) { dismisses += 1 }
    let cap = CapacitorKeyboard(viewport: 800) { _ in XCTFail() }
    let first = rn.attach(native.register)
    let second = cap.attach(source.register)
    try await first.ready()
    try await second.ready()
    try rn.toggle()
    XCTAssertEqual(dismisses, 0)
    var events: [KeyboardSession.Event] = []
    let stop = rn.provider.observe { events.append($0) }
    let frame = KeyboardSession.Frame(
      height: 240, screen: 800, duration: .milliseconds(180), curve: "linear")
    source.receive?(frame)
    native.receive?(frame)
    XCTAssertEqual(rn.provider.state.screenHeight, 560)
    XCTAssertEqual(cap.provider.state.screenHeight, 800)
    try rn.toggle()
    XCTAssertEqual(dismisses, 1)
    native.receive?(.init(height: 260, screen: 800))
    native.receive?(.init(height: 0, screen: 800))
    first.cancel()
    first.cancel()
    native.receive?(frame)
    XCTAssertEqual(events.map(\.kind), [.show, .height, .hide])
    XCTAssertEqual(events.first?.curve, "linear")
    XCTAssertEqual(events.first?.duration, .milliseconds(180))
    XCTAssertEqual(native.releaseCount, 1)
    stop()
    second.cancel()
    XCTAssertEqual(source.releaseCount, 1)
  }

  @MainActor func testStatusBarDefaults() throws {
    var calls: [ReactNativeStatusBar.Request] = []
    let android = try ReactNativeStatusBar(
      android: true, animated: false, initialStyle: .dark, initialBackground: "surface"
    ) { calls.append($0) }
    XCTAssertEqual(calls, [.barStyle("dark-content", false), .background("surface", false)])
    XCTAssertEqual(android.provider.state.style, .dark)
    let ios = try ReactNativeStatusBar(
      height: 48, initialStyle: .system, initialBackground: "primary"
    ) { calls.append($0) }
    XCTAssertEqual(ios.provider.state.height, 48)
    XCTAssertEqual(calls.last, .barStyle("default", true))
    var commands: [CapacitorStatusBar.Request] = []
    let cap = CapacitorStatusBar(ios: false, initial: .init(background: "surface", style: .light)) {
      commands.append($0)
    }
    XCTAssertEqual(cap.provider.state.style, .light)
    try cap.configure(
      background: "primary", style: .system, visible: false, overlay: true, animation: .fade)
    XCTAssertEqual(
      commands,
      [.background("primary"), .setStyle("DEFAULT"), .hide("NONE"), .overlaysWebView(true)])
  }

  @MainActor func testSplashConfiguration() async throws {
    var received: [SplashController.Action] = []
    let cap = CapacitorSplash(
      show: { received.append(.show($0)) }, hide: { received.append(.hide($0)) })
    XCTAssertTrue(cap.capabilities.spinnerSupported)
    XCTAssertTrue(cap.capabilities.configurable)
    XCTAssertFalse(cap.capabilities.dynamicBackground)
    cap.configure(duration: .seconds(7), fadeIn: .milliseconds(4))
    cap.configure(fadeOut: .milliseconds(6))
    try await cap.provider.show()
    try await cap.provider.hide()
    XCTAssertEqual(
      received,
      [
        .show(.init(duration: .seconds(7), fadeIn: .milliseconds(4), fadeOut: .milliseconds(6))),
        .hide(.milliseconds(6)),
      ])
    var prevented = false
    let rn = try await ReactNativeSplash(
      preventAutoHide: false, prevent: { prevented = true }, hide: {})
    XCTAssertFalse(rn.capabilities.spinnerSupported)
    XCTAssertFalse(rn.capabilities.configurable)
    try await rn.provider.show()
    XCTAssertTrue(prevented)
    try await rn.provider.hide()
    XCTAssertFalse(rn.provider.state.visible)
  }

  @MainActor func testLifecycleEvents() async throws {
    let host = InputStreamHost<LifecycleSession.Signal>()
    let cap = CapacitorLifecycle()
    let subscription = cap.provider.attach(register: host.register)
    try await subscription.ready()
    var events: [LifecycleSession.Event] = []
    let stop = cap.provider.observe { events.append($0) }
    let url = try XCTUnwrap(URL(string: "sample://docs"))
    host.receive?(.active(false))
    host.receive?(.network(connected: false, kind: "cellular"))
    XCTAssertEqual(cap.provider.network, .init(link: .offline, expensive: false))
    host.receive?(.open(url))
    host.receive?(.warning)
    host.receive?(.terminate)
    host.receive?(.active(true))
    XCTAssertEqual(Array(events.suffix(3)), [.open(url), .memoryWarning, .terminate])
    XCTAssertEqual(cap.provider.phase, .background)
    XCTAssertEqual(host.releaseCount, 1)
    stop()
    let rn = ReactNativeLifecycle(
      initialState: "active", trackURLs: false, trackMemoryWarnings: false)
    let next = rn.attach(host.register)
    try await next.ready()
    var actual: [LifecycleSession.Event] = []
    let cancel = rn.provider.observe { actual.append($0) }
    host.receive?(.open(url))
    host.receive?(.warning)
    host.receive?(.phase("inactive"))
    XCTAssertEqual(actual.count, 1)
    XCTAssertEqual(rn.provider.phase, .inactive)
    cancel()
    rn.provider.destroy()
    XCTAssertEqual(host.releaseCount, 2)
  }

  @MainActor func testLateListenerRelease() async throws {
    let lifecycle = CapacitorLifecycle()
    let host = InputStreamHost<LifecycleSession.Signal>()
    let handle = lifecycle.provider.attach { callback in
      let stop = try await host.register(callback)
      lifecycle.provider.destroy()
      return stop
    }
    do {
      try await handle.ready()
      XCTFail()
    } catch is CancellationError {}
    XCTAssertEqual(host.releaseCount, 1)
    host.receive?(.active(false))
    XCTAssertEqual(lifecycle.provider.phase, .active)
  }

  @MainActor func testConnectivityProbe() async throws {
    let rn = ReactNativeLifecycle(initialState: "active")
    let mock = Probe()
    let endpoint = try XCTUnwrap(URL(string: "https://example.test/health"))
    for value in [true, false, false] {
      let result = try await rn.checkConnectivity(at: endpoint, timeout: 2, transport: mock)
      XCTAssertEqual(result, value)
      XCTAssertEqual(rn.provider.network?.connected, value)
    }
    let requests = await mock.requests
    XCTAssertEqual(requests.map(\.httpMethod), ["HEAD", "HEAD", "HEAD"])
    XCTAssertTrue(
      requests.allSatisfy {
        $0.timeoutInterval == 2 && $0.url == endpoint
          && $0.value(forHTTPHeaderField: "Authorization") == nil
      })
  }
}
