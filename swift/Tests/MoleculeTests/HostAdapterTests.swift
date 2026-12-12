import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if os(macOS)
  import AppKit
#endif

private actor HostBadgeProbe: CapacitorBadgePlugin {
  var count = 4
  var allowed = false
  var actions = [String]()
  func get() -> Int { count }
  func set(count: Int) {
    self.count = count
    actions.append("set")
  }
  func increase() {
    count += 1
    actions.append("increase")
  }
  func decrease() {
    count -= 1
    actions.append("decrease")
  }
  func clear() {
    count = 0
    actions.append("clear")
  }
  func isSupported() -> Bool { true }
  func permission(request: Bool) -> String {
    if request { allowed = true }
    return allowed ? "granted" : "prompt-with-rationale"
  }
}
@MainActor private final class HostAuthProbe: DeviceAuthentication {
  var biometric = BiometricKind.face
  var isSecure = true
  var failure: BiometricPrompt.Failure?
  var reasons: [String] = []
  func authenticate(reason: String, allowPasscode: Bool) throws -> Bool {
    reasons.append(reason)
    if let failure { throw failure }
    return biometric != .unavailable || allowPasscode
  }
}
@MainActor private final class HostClipboardProbe: RichPasteboard {
  var item = ClipboardPayload()
  var fail = false
  func readText() -> String? { item.text }
  func readHTML() -> String? { item.html }
  func readImage() -> ClipboardPayload.Image? { item.image }
  func writeItem(_ item: ClipboardPayload) { self.item = item }
  func write(text: String, html: String?) throws {
    if fail { throw DeviceError.denied }
    item = .init(text: text, html: html)
  }
  func clear() { item = .init() }
}
@MainActor final class HostAdapterTests: XCTestCase {
  func testCapacitorBadge() async throws {
    let host = HostBadgeProbe()
    let badge = CapacitorBadge(plugin: host)
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.badge, badge)
    let provider = try await registry.require(DeviceBonds.badge)
    let initial = await provider.permission()
    XCTAssertEqual(initial, .prompt)
    let granted = try await provider.requestPermission()
    XCTAssertEqual(granted, .granted)
    XCTAssertEqual(CapacitorBadge.permission("denied"), .denied)
    XCTAssertEqual(CapacitorBadge.permission("new"), .unsupported)
    let first = try await badge.increment()
    XCTAssertEqual(first, 5)
    let second = try await badge.decrement()
    XCTAssertEqual(second, 4)
    let skipped = try await badge.increment(4)
    XCTAssertEqual(skipped, 8)
    let zero = try await badge.decrement(10)
    XCTAssertEqual(zero, 0)
    try await badge.display(-5)
    let state = try await badge.state()
    XCTAssertEqual(state.count, 0)
    XCTAssertTrue(state.permissionGranted)
    let calls = await host.actions
    XCTAssertEqual(calls, ["increase", "decrease", "set", "clear", "clear"])
    try await withThrowingTaskGroup(of: Void.self) { group in
      for _ in 0..<12 { group.addTask { _ = try await badge.increment(2) } }
      try await group.waitForAll()
    }
    let count = try await badge.count()
    XCTAssertEqual(count, 24)
    let unsupported = await CapacitorBadge().permission()
    XCTAssertEqual(unsupported, .unsupported)
  }
  func testBiometrics() async throws {
    let host = HostAuthProbe()
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.authentication, host)
    let bonded = try await registry.require(DeviceBonds.authentication)
    let available = BiometricPrompt.availability(bonded)
    XCTAssertTrue(available.available)
    XCTAssertTrue(available.enrolled)
    XCTAssertEqual(available.biometric, .face)
    let prompt = BiometricPrompt(reason: "Unlock vault")
    let success = await prompt.authenticate(using: bonded)
    XCTAssertTrue(success.success)
    for failure: BiometricPrompt.Failure in [
      .userCancel, .systemCancel, .userFallback, .lockout, .notEnrolled, .unavailable, .unknown,
    ] {
      host.failure = failure
      let outcome = await prompt.authenticate(using: bonded)
      XCTAssertFalse(outcome.success)
      XCTAssertEqual(outcome.errorCode, failure)
    }
    host.failure = nil
    host.biometric = .unavailable
    let unavailable = await prompt.authenticate(using: bonded)
    XCTAssertEqual(unavailable.errorCode, .unavailable)
    let fallback = await BiometricPrompt(reason: "Use passcode", allowDeviceCredential: true)
      .authenticate(using: bonded)
    XCTAssertTrue(fallback.success)
    let invalid = await BiometricPrompt(reason: "  ").authenticate(using: bonded)
    XCTAssertFalse(invalid.success)
    XCTAssertEqual(host.reasons.last, "Use passcode")
    XCTAssertEqual(host.reasons.count, 9)
  }
  func testReactNativeClipboard() async throws {
    let board = HostClipboardProbe()
    let registry = BondRegistry()
    let rn = ReactNativeClipboard(board, pollForChanges: true, pollInterval: .milliseconds(2))
    await registry.bond(DeviceBonds.clipboard, rn)
    let provider = try await registry.require(DeviceBonds.clipboard)
    try provider.write(text: "plain", html: "<b>rich</b>")
    XCTAssertEqual(board.item, .init(text: "plain"))
    try rn.writeHTML("<i>markup</i>")
    XCTAssertNil(rn.readHTML())
    XCTAssertEqual(rn.readText(), "<i>markup</i>")
    XCTAssertEqual(rn.availableTypes, ["text/plain"])
    var events = rn.changes().makeAsyncIterator()
    let added = await events.next()
    XCTAssertEqual(added?.types, ["text/plain"])
    rn.clear()
    let removed = await events.next()
    XCTAssertEqual(removed?.hasContent, false)
    let image = try ClipboardPayload.Image(dataURL: "data:image/png;base64,AQID")
    try rn.write(.init(image: image))
    XCTAssertEqual(rn.readImage()?.data, Data([1, 2, 3]))
    XCTAssertEqual(rn.availableTypes, ["image/png"])
    var disabled = ReactNativeClipboard(board).changes().makeAsyncIterator()
    let none = await disabled.next()
    XCTAssertNil(none)
  }
  func testWebClipboard() async throws {
    let board = HostClipboardProbe()
    var legacy = [String]()
    let web = WebClipboard(board) { value in
      legacy.append(value)
      return true
    }
    try web.writeHTML("<p>Hello <b>there</b></p>")
    XCTAssertEqual(web.readText(), "Hello there")
    XCTAssertEqual(web.readHTML(), "<p>Hello <b>there</b></p>")
    let image = try ClipboardPayload.Image(mimeType: "image/jpeg", data: Data([0, 2]))
    let payload = ClipboardPayload(text: "caption", html: "<b>caption</b>", image: image)
    try web.write(payload)
    XCTAssertEqual(web.read(), payload)
    XCTAssertEqual(web.read(preferred: ["text/html"]), .init(html: "<b>caption</b>"))
    XCTAssertEqual(
      web.read(preferred: ["image/jpeg"]).image?.dataURL, "data:image/jpeg;base64,AAI=")
    XCTAssertEqual(web.read(preferred: ["image/png"]), .init(text: "caption"))
    XCTAssertThrowsError(try ClipboardPayload.Image(dataURL: "data:application/pdf;base64,AAI="))
    web.clear()
    XCTAssertFalse(web.read().hasContent)
    board.fail = true
    try web.write(text: "retry", html: nil)
    XCTAssertEqual(legacy, ["retry"])
    let strict = WebClipboard(board, legacyCopyFallback: false) { _ in true }
    XCTAssertThrowsError(try strict.write(text: "strict", html: nil))
    XCTAssertFalse(WebClipboard(nil).canWrite)
    XCTAssertThrowsError(try WebClipboard(nil).write(payload))
  }
  func testNetwork() async throws {
    let initial = NetworkConnection(.init(link: .offline))
    let connected = NetworkConnection(.init(link: .wired))
    let metered = NetworkConnection(.init(link: .wifi, expensive: true))
    XCTAssertTrue(connected.suitableForLargeDownload)
    XCTAssertFalse(metered.suitableForLargeDownload)
    XCTAssertFalse(
      NetworkConnection(.init(link: .wifi, constrained: true)).suitableForLargeDownload)
    XCTAssertFalse(NetworkConnection(.init(link: .cellular)).suitableForLargeDownload)
    let monitor = NetworkMonitor(source: {
      AsyncStream { sink in
        for value in [initial, connected, metered, initial] { sink.yield(value) }
        sink.finish()
      }
    })
    let first = try await monitor.status()
    XCTAssertFalse(first.connected)
    let result = try await monitor.whenOnline { 42 }
    XCTAssertEqual(result, 42)
    var changes = [NetworkConnection.Change]()
    for await change in monitor.changes() { changes.append(change) }
    XCTAssertEqual(changes.map(\.online), [true, false, false])
    XCTAssertEqual(changes.map(\.offline), [false, false, true])
    XCTAssertEqual(changes.map(\.connectionTypeChanged), [true, true, true])
    let offline = NetworkMonitor(source: {
      AsyncStream { sink in
        sink.yield(initial)
        sink.finish()
      }
    })
    let waited = await offline.waitForConnection(timeout: .milliseconds(10))
    XCTAssertFalse(waited)
    let endpoint = try XCTUnwrap(URL(string: "https://example.test/availability"))
    let ok = await NetworkMonitor.checkConnectivity(endpoint, timeout: 4) { request in
      XCTAssertEqual(request.httpMethod, "HEAD")
      XCTAssertEqual(request.timeoutInterval, 4)
      XCTAssertEqual(request.url, endpoint)
      return 204
    }
    XCTAssertTrue(ok)
    let rejected = await NetworkMonitor.checkConnectivity(endpoint) { _ in 503 }
    XCTAssertFalse(rejected)
    let unreachable = await NetworkMonitor.checkConnectivity(endpoint) { _ in
      throw URLError(.timedOut)
    }
    XCTAssertFalse(unreachable)
  }
  func testReactNativeNetwork() async throws {
    let payload =
      #"{"type":"cellular","isConnected":true,"details":{"cellularGeneration":"5g","isConnectionExpensive":true}}"#
    let cellular = try JSONDecoder().decode(
      ReactNativeNetwork.NetInfo.self, from: Data(payload.utf8))
    XCTAssertEqual(cellular.connection.generation, .fifth)
    XCTAssertEqual(cellular.connection.metered, true)
    let unknown = ReactNativeNetwork.NetInfo(type: "satellite", isConnected: nil)
    XCTAssertEqual(unknown.connection.type, .unknown)
    XCTAssertFalse(unknown.connection.connected)
    let vpn = ReactNativeNetwork.NetInfo(
      type: "vpn", isConnected: true, details: .init(cellularGeneration: "3g"))
    XCTAssertNil(vpn.connection.generation)
    XCTAssertEqual(vpn.connection.type, .vpn)
    let adapter = ReactNativeNetwork {
      AsyncStream { sink in
        sink.yield(unknown)
        sink.yield(cellular)
        sink.yield(vpn)
        sink.finish()
      }
    }
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.network, adapter)
    let provider = try await registry.require(DeviceBonds.network)
    var values = [NetworkStatus]()
    for await value in provider.changes() { values.append(value) }
    XCTAssertEqual(
      values, [.init(link: .offline), .init(link: .cellular, expensive: true), .init(link: .other)])
    var events = [NetworkConnection.Change]()
    for await event in adapter.monitor.changes() { events.append(event) }
    XCTAssertEqual(events.map(\.current.type), [.cellular, .vpn])
    XCTAssertEqual(events.map(\.connectivityChanged), [true, false])
  }
  func testShare() async throws {
    let pdf = ShareContent.File(path: "file:///tmp/Invoice.PDF")
    XCTAssertEqual(pdf.mimeType, "application/pdf")
    XCTAssertEqual(pdf.url.path, "/tmp/Invoice.PDF")
    XCTAssertEqual(ShareContent.File(path: "unknown.zz").mimeType, "application/octet-stream")
    let pdfOnly = SharingCapabilities(
      supported: true, fileSharing: true, multipleFiles: false, mimeTypes: ["application/pdf"])
    XCTAssertTrue(pdfOnly.accepts(.init(files: [pdf])))
    XCTAssertFalse(pdfOnly.accepts(.init(files: [pdf, pdf])))
    XCTAssertFalse(pdfOnly.accepts(.init(files: [.init(path: "note.txt")])))
    XCTAssertFalse(pdfOnly.accepts(.init(dialogTitle: "Empty")))
    let value = ShareContent(
      title: "Example", text: "A & B+", url: URL(string: "https://example.test/a?x=3"))
    XCTAssertEqual(
      value.destination(.telegram)?.absoluteString,
      "https://t.me/share/url?url=https%3A%2F%2Fexample.test%2Fa%3Fx%3D3&text=A+%26+B%2B")
    XCTAssertEqual(value.destination(.whatsapp)?.absoluteString, "https://wa.me/?text=A+%26+B%2B")
    XCTAssertEqual(
      value.destination(.email)?.absoluteString, "mailto:?subject=Example&body=A+%26+B%2B")
    XCTAssertNil(ShareContent(title: "test\nBcc: other").destination(.email))
    XCTAssertNil(ShareContent(text: "no link").destination(.linkedin))
  }
  func testCapacitorShare() async throws {
    var payloads = [CapacitorShare.Payload]()
    let host = CapacitorShare(
      plugin: .init(
        canShare: { true },
        send: { payload in
          payloads.append(payload)
          return "com.apple.mail"
        }))
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.share, host)
    let provider = try await registry.require(DeviceBonds.share)
    let result = await provider.shareFiles(
      [.init(path: "/tmp/1.pdf"), .init(path: "/tmp/2.pdf")],
      content: .init(title: "Files", dialogTitle: "Send"))
    XCTAssertTrue(result.completed)
    XCTAssertEqual(result.activityType, "com.apple.mail")
    XCTAssertEqual(payloads.first?.files, ["/tmp/1.pdf", "/tmp/2.pdf"])
    XCTAssertEqual(payloads.first?.dialogTitle, "Send")
    let browser = CapacitorShare(navigator: { _ in throw CancellationError() })
    let cancelled = await browser.shareText("Hi")
    XCTAssertEqual(cancelled, .cancelled)
    let rejected = await browser.shareFiles([.init(path: "/tmp/private")])
    XCTAssertFalse(rejected.completed)
    XCTAssertNotNil(rejected.error)
    let failed = await CapacitorShare(
      plugin: .init(canShare: { true }, send: { _ in throw DeviceError.denied })
    ).shareText("Hi")
    XCTAssertFalse(failed.completed)
    XCTAssertNotNil(failed.error)
  }
  func testPlatform() async throws {
    let mobile = HostPlatform.detect(
      capacitor: "ios", electron: true, userAgent: "Linux",
      environment: ["NODE_ENV": "production", "npm_package_version": "2.1"])
    XCTAssertTrue(mobile.isMobile && mobile.isNative && mobile.isProduction)
    XCTAssertFalse(mobile.isWeb || mobile.isDevelopment || mobile.isDesktop)
    XCTAssertEqual(mobile.appVersion, "2.1")
    XCTAssertTrue(mobile.matches(.android, .ios))
    XCTAssertEqual(mobile.onPlatform([.ios: { 1 }], default: { 2 }), 1)
    XCTAssertEqual(mobile.onPlatform([.linux: { 1 }], default: { 2 }), 2)
    XCTAssertEqual(
      HostPlatform.detect(product: "ReactNative", userAgent: "Android").platform, .android)
    XCTAssertTrue(HostPlatform.detect(userAgent: "iPhone").isWeb)
    XCTAssertEqual(HostPlatform.detect(electron: true, userAgent: "Mac").platform, .macos)
    XCTAssertEqual(HostPlatform.detect(electron: true, userAgent: "Windows").platform, .windows)
    XCTAssertTrue(HostPlatform.current.isNative)
    let launch = PlatformLaunch()
    var urls = [URL]()
    var count = 0
    let link = try XCTUnwrap(URL(string: "app://settings"))
    try await launch.initialize(
      deviceReady: {}, registerPush: { throw DeviceError.denied }, launchURL: link,
      onLink: { urls.append($0) }, onReady: { count += 1 })
    try await launch.initialize(
      deviceReady: {}, onLink: { urls.append($0) }, onReady: { count += 1 })
    XCTAssertTrue(launch.state.ready && launch.state.deviceReady && launch.state.pushReady)
    XCTAssertNotNil(launch.state.warning)
    XCTAssertEqual(urls, [link])
    XCTAssertEqual(count, 1)
    launch.destroy()
    XCTAssertFalse(launch.state.ready)
  }
  #if os(macOS)
    func testAppleHostAdapters() async throws {
      let board = NSPasteboard.withUniqueName()
      defer { board.releaseGlobally() }
      let clipboard = WebClipboard(AppleRichPasteboard(board))
      try clipboard.writeHTML("<i>abc</i>")
      XCTAssertEqual(clipboard.read(), .init(text: "abc", html: "<i>abc</i>"))
      _ = MoleculeDeviceShare(.init(text: "Share")).body
      _ = MoleculeBiometricButton(.init(reason: "Verify"), provider: HostAuthProbe()) { _ in }
      _ = MoleculeNetworkStatus()
    }
  #endif
}

extension HostAdapterTests {
  func testBadgeCapabilities() async throws {
    let absent = CapacitorBadge()
    let unavailable = await absent.capabilities
    XCTAssertFalse(unavailable.supported)
    XCTAssertFalse(unavailable.requiresPermission)
    let native = CapacitorBadge(plugin: HostBadgeProbe())
    let real = await native.capabilities
    XCTAssertTrue(real.supported && real.canClear && real.requiresPermission)
    XCTAssertFalse(real.supportsText)
    let web = CapacitorBadge(fallback: native)
    let fallback = await web.capabilities
    XCTAssertTrue(fallback.supported)
    XCTAssertFalse(fallback.requiresPermission)
    try await web.display(6)
    let count = try await web.count()
    XCTAssertEqual(count, 6)
    try await web.clear()
    let after = try await native.count()
    XCTAssertEqual(after, 0)
  }
  func testPasteboardCapabilities() throws {
    let bridge = ReactNativeClipboard(HostClipboardProbe())
    XCTAssertFalse(bridge.hasContent)
    XCTAssertTrue(bridge.capabilities.canReadImage && bridge.capabilities.canWriteImage)
    XCTAssertFalse(bridge.capabilities.canReadHTML)
    try bridge.write(.init(text: "words", html: "<p>content</p>"))
    XCTAssertTrue(bridge.hasContent)
    XCTAssertEqual(bridge.read(), .init(text: "words"))
    bridge.clear()
    XCTAssertFalse(bridge.hasContent)
    XCTAssertEqual(bridge.read().text, "")
  }
  func testVibrationFallback() async throws {
    var pulses: [[Int]] = []
    let bridge = CapacitorFeedback(fallback: { pulses.append($0) })
    XCTAssertTrue(bridge.capabilities.customPatterns)
    try await bridge.playPattern([.impact(.soft), .pause(1), .impact(.rigid)])
    try await bridge.impact()
    try await bridge.notification(.error)
    try await bridge.selection()
    try await bridge.vibrate()
    XCTAssertEqual(pulses, [[10], [35], [20], [40, 30, 40], [8], [300]])
    XCTAssertFalse(CapacitorFeedback().capabilities.supported)
  }
  func testBrowserShareFields() async throws {
    var payload: CapacitorShare.Payload?
    let bridge = CapacitorShare(navigator: { payload = $0 })
    let link = try XCTUnwrap(URL(string: "https://example.test/documents"))
    let outcome = await bridge.share(
      .init(title: "Document", text: "Summary", url: link, dialogTitle: "Native-only sheet"))
    XCTAssertTrue(outcome.completed)
    XCTAssertEqual(payload?.title, "Document")
    XCTAssertEqual(payload?.text, "Summary")
    XCTAssertEqual(payload?.url, link.absoluteString)
    XCTAssertNil(payload?.dialogTitle)
    XCTAssertNil(payload?.files)
    let inactive = CapacitorShare(
      plugin: .init(
        canShare: { false },
        send: { _ in
          XCTFail()
          return nil
        }))
    let blocked = await inactive.shareText("Unavailable")
    XCTAssertFalse(blocked.completed)
  }

  func testSharedNetInfo() async throws {
    let (updates, sink) = AsyncStream<ReactNativeNetwork.NetInfo>.makeStream()
    let source = ReactNativeNetwork { updates }.shared()
    XCTAssertTrue(source.capabilities.canDetectCellularGeneration)
    XCTAssertTrue(source.capabilities.canDetectMetered)
    XCTAssertFalse(source.capabilities.canEstimateSpeed)
    var first = source.changes().makeAsyncIterator()
    let finish = Task {
      try? await Task.sleep(for: .seconds(3))
      sink.finish()
    }
    defer {
      finish.cancel()
      sink.finish()
    }
    sink.yield(.init(type: "wifi", isConnected: true))
    let one = await first.next()
    XCTAssertEqual(one?.link, .wifi)
    var second = source.monitor.updates().makeAsyncIterator()
    let snapshot = await second.next()
    XCTAssertEqual(snapshot?.type, .wifi)
    sink.yield(.init(type: "none", isConnected: false))
    let left = await first.next()
    let right = await second.next()
    XCTAssertEqual(left?.link, .offline)
    XCTAssertEqual(right?.connected, false)
    sink.finish()
    let last = await first.next()
    XCTAssertNil(last)
  }
}
