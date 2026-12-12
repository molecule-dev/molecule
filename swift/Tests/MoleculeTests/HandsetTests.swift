import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class HandsetTests: XCTestCase {
  @MainActor func testKeyboard() async throws {
    var commands: [KeyboardSession.Command] = []
    let keyboard = KeyboardSession(screenHeight: 900, capabilities: [.show, .hide, .scroll]) {
      commands.append($0)
    }
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.keyboard, keyboard)
    let installed = await registry.getProvider(DeviceBonds.keyboard)
    XCTAssertEqual(installed?.state.screenHeight, 900)
    XCTAssertThrowsError(try keyboard.apply(.style(.dark)))
    var events: [KeyboardSession.Event] = []
    let remove = keyboard.observe { events.append($0) }
    try keyboard.toggle()
    XCTAssertFalse(keyboard.state.visible)
    keyboard.receive(height: 280, screenHeight: 620, duration: .milliseconds(220), curve: "linear")
    keyboard.receive(height: 280, screenHeight: 620)
    keyboard.receive(height: 300, screenHeight: 600)
    XCTAssertEqual(keyboard.state.height, 300)
    try keyboard.dismissOutsideInput(isEditingTarget: true)
    try keyboard.dismissOutsideInput(isEditingTarget: false)
    XCTAssertEqual(commands, [.show, .hide])
    keyboard.receive(height: 0, screenHeight: 900)
    remove()
    keyboard.receive(height: 200, screenHeight: 700)
    XCTAssertEqual(events.map(\.kind), [.show, .height, .hide])
    XCTAssertEqual(events.first?.curve, "linear")
    XCTAssertEqual(events.first?.duration, .milliseconds(220))
    XCTAssertEqual(events.last?.state.height, 0)
  }

  @MainActor func testKeyboardCapacitor() async throws {
    var calls: [CapacitorKeyboard.Request] = []
    let bridge = CapacitorKeyboard(viewport: 700) { calls.append($0) }
    try bridge.provider.apply(.style(.dark))
    try bridge.provider.apply(.style(.system))
    try bridge.provider.apply(.resize(.ionic))
    try bridge.provider.apply(.accessory(visible: false))
    try bridge.provider.apply(.scroll(enabled: false, padding: 0))
    bridge.willChange(keyboardHeight: 200, viewport: 700)
    try bridge.provider.toggle()
    XCTAssertEqual(
      calls,
      [
        .style("DARK"), .style("DEFAULT"), .resize("ionic"), .accessoryVisible(false),
        .scrollDisabled(true), .hide,
      ])
    XCTAssertEqual(bridge.provider.state.screenHeight, 700)
    let android = CapacitorKeyboard(viewport: 900, ios: false) { calls.append($0) }
    XCTAssertEqual(android.provider.capabilities, [.show, .hide])
    XCTAssertThrowsError(try android.provider.apply(.accessory(visible: true)))
  }

  @MainActor func testKeyboardReactNative() async throws {
    var dismissed = 0
    let bridge = ReactNativeKeyboard(screen: 800) { dismissed += 1 }
    XCTAssertThrowsError(try bridge.provider.apply(.show))
    XCTAssertThrowsError(try bridge.provider.apply(.resize(.body)))
    bridge.didChange(height: 250, screen: 800, durationMs: 150)
    XCTAssertEqual(bridge.provider.state.screenHeight, 550)
    try bridge.provider.toggle()
    XCTAssertEqual(dismissed, 1)
    bridge.didChange(height: 0, screen: 800)
    XCTAssertFalse(bridge.provider.state.visible)
    XCTAssertEqual(bridge.provider.state.screenHeight, 800)
  }

  @MainActor func testStatusBar() async throws {
    var commands: [StatusBarSession.Command] = []
    let bar = StatusBarSession(capabilities: Set(StatusBarSession.Capability.allCases)) {
      if $0 == .background("rejected") { throw DeviceError.denied }
      commands.append($0)
    }
    let registry = BondRegistry()
    await registry.setProvider(DeviceBonds.statusBar, bar)
    try bar.match("background", in: MoleculeTheme())
    XCTAssertEqual(bar.state.style, .dark)
    try bar.match("background", in: .dark)
    XCTAssertEqual(bar.state.style, .light)
    XCTAssertThrowsError(try bar.match("missing", in: MoleculeTheme()))
    XCTAssertThrowsError(try bar.apply(.background("rejected")))
    XCTAssertEqual(bar.state.background, "background")
    try bar.preset(.transparent)
    XCTAssertTrue(bar.state.overlays)
    try bar.preset(.hidden)
    let installed = await registry.getProvider(DeviceBonds.statusBar)
    XCTAssertEqual(installed?.state.visible, false)
    XCTAssertEqual(commands.last, .visible(false, .none))
    try bar.preset(.light)
    XCTAssertTrue(bar.state.visible)
    XCTAssertFalse(bar.state.overlays)
  }

  @MainActor func testStatusBarCapacitor() async throws {
    var calls: [CapacitorStatusBar.Request] = []
    let bridge = CapacitorStatusBar { calls.append($0) }
    try bridge.provider.configure(
      background: "primary", style: .dark, visible: false, overlay: true, animation: .slide)
    try bridge.provider.apply(.style(.light))
    XCTAssertEqual(
      calls, [.setStyle("LIGHT"), .hide("SLIDE"), .overlaysWebView(true), .setStyle("DARK")])
    bridge.info(visible: true, style: "light", color: "surface", overlays: false)
    XCTAssertEqual(bridge.provider.state, .init(background: "surface", style: .dark))
    bridge.info(visible: true, style: "DARK")
    XCTAssertEqual(bridge.provider.state.style, .light)
    let android = CapacitorStatusBar(ios: false) { calls.append($0) }
    XCTAssertThrowsError(try android.provider.apply(.visible(false, .fade)))
    try android.provider.apply(.background("surface"))
    XCTAssertEqual(calls.last, .background("surface"))
  }

  @MainActor func testStatusBarReactNative() async throws {
    var calls: [ReactNativeStatusBar.Request] = []
    let ios = ReactNativeStatusBar(animated: false, height: 44) { calls.append($0) }
    try ios.provider.configure(
      background: "primary", style: .light, visible: false, overlay: true, animation: .fade)
    XCTAssertEqual(ios.provider.state.height, 44)
    XCTAssertEqual(calls, [.barStyle("light-content", false), .hidden(true, "fade")])
    let android = ReactNativeStatusBar(android: true) { calls.append($0) }
    try android.provider.configure(background: "surface", style: .dark, overlay: true)
    XCTAssertEqual(
      Array(calls.suffix(3)),
      [.background("surface", true), .barStyle("dark-content", true), .translucent(true)])
    XCTAssertFalse(ios.provider.capabilities.contains(.overlay))
  }

  @MainActor func testSplashScreen() async throws {
    let splash = SplashController.overlay(configuration: .init(fadeOut: .zero))
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.splashScreen, splash)
    var transitions: [SplashController.Action] = []
    let remove = splash.observe { transitions.append($0) }
    try await splash.show()
    splash.startTask("user")
    splash.startTask("user")
    splash.startTask("data")
    XCTAssertEqual(splash.pending.count, 2)
    try await splash.completeTask("user")
    try await splash.hideWhenReady { false }
    XCTAssertTrue(splash.state.visible)
    try await splash.completeTask("data")
    try await splash.completeTask("data")
    XCTAssertEqual(transitions, [.show(splash.configuration), .hide(.zero)])
    remove()
    try await splash.show()
    let value = try await splash.whileLoading(minimum: .zero) { 17 }
    XCTAssertEqual(value, 17)
    let installed = await registry.getProvider(DeviceBonds.splashScreen)
    XCTAssertEqual(installed?.state.visible, false)
    XCTAssertEqual(transitions.count, 2)
    try await splash.show()
    do {
      let _: Int = try await splash.whileLoading(minimum: .zero) { throw DeviceError.denied }
      XCTFail("The loading error must propagate")
    } catch DeviceError.denied {}
    XCTAssertFalse(splash.state.visible)
  }

  @MainActor func testSplashScreenCapacitor() async throws {
    var events: [SplashController.Action] = []
    let options = SplashController.Options(
      duration: .seconds(3), fadeIn: .milliseconds(180), fadeOut: .milliseconds(220), spinner: true)
    let bridge = CapacitorSplash(
      defaults: options, show: { events.append(.show($0)) },
      hide: { fade in
        if fade == .seconds(1) { throw DeviceError.denied }
        events.append(.hide(fade))
      })
    try await bridge.provider.show()
    do {
      try await bridge.provider.hide(fade: .seconds(1))
      XCTFail("Expected failure")
    } catch DeviceError.denied {}
    XCTAssertTrue(bridge.provider.state.visible)
    XCTAssertFalse(bridge.provider.state.animating)
    try await bridge.provider.hide()
    XCTAssertEqual(events, [.show(options), .hide(.milliseconds(220))])
    try await bridge.provider.show(options: .init(spinner: false))
    try await bridge.provider.hide(fade: .zero)
    XCTAssertEqual(events.last, .hide(.zero))
  }

  @MainActor func testSplashScreenReactNative() async throws {
    var prevent = 0
    var hidden = 0
    let bridge = try await ReactNativeSplash(prevent: { prevent += 1 }, hide: { hidden += 1 })
    XCTAssertEqual(prevent, 1)
    XCTAssertTrue(bridge.provider.state.visible)
    try await bridge.provider.hide()
    XCTAssertEqual(hidden, 1)
    XCTAssertFalse(bridge.provider.state.visible)
    try await bridge.provider.show()
    XCTAssertEqual(prevent, 2)
    let manual = try await ReactNativeSplash(
      preventAutoHide: false, prevent: { prevent += 1 }, hide: { hidden += 1 })
    XCTAssertEqual(prevent, 2)
    try await manual.provider.forceHide()
    XCTAssertEqual(hidden, 2)
  }

  @MainActor func testLifecycle() async throws {
    let link = try XCTUnwrap(URL(string: "example://start"))
    let session = LifecycleSession(launch: .init(url: link, extras: ["mode": "demo"]))
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.lifecycle, session)
    let installed = await registry.getProvider(DeviceBonds.lifecycle)
    XCTAssertEqual(installed?.launch?.extras["mode"], "demo")
    var events: [LifecycleSession.Event] = []
    var cancelled = 0
    session.onDestroy { cancelled += 1 }
    let remove = session.observe { events.append($0) }
    let at = Date(timeIntervalSince1970: 60)
    session.change(.active, at: at)
    session.change(.active)
    session.open(link)
    session.memoryWarning()
    XCTAssertNil(LifecycleSession.Battery(level: -1, charging: false))
    let battery = try XCTUnwrap(
      LifecycleSession.Battery(
        level: 0.6, charging: true, chargingTime: 120, dischargingTime: .infinity))
    XCTAssertNil(battery.dischargingTime)
    session.update(battery: battery)
    session.update(battery: battery)
    session.terminate()
    session.destroy()
    session.change(.inactive)
    session.open(link)
    XCTAssertEqual(session.phase, .active)
    XCTAssertEqual(cancelled, 1)
    XCTAssertEqual(
      events,
      [
        .phase(previous: .unknown, current: .active, time: at), .open(link), .memoryWarning,
        .battery(battery), .terminate,
      ])
    remove()
  }

  @MainActor func testLifecycleCapacitor() async throws {
    let link = try XCTUnwrap(URL(string: "example://launch"))
    let bridge = CapacitorLifecycle(active: false, launchURL: link)
    XCTAssertEqual(bridge.provider.launch?.url, link)
    XCTAssertEqual(bridge.provider.phase, .background)
    var changes: [LifecycleSession.Event] = []
    let stop = bridge.provider.observe { changes.append($0) }
    bridge.appStateChange(isActive: false)
    bridge.appStateChange(isActive: true)
    bridge.networkStatusChange(connected: true, connectionType: "CELLULAR")
    XCTAssertEqual(bridge.provider.network, .init(link: .cellular, expensive: true))
    bridge.networkStatusChange(connected: true, connectionType: "Ethernet")
    XCTAssertEqual(bridge.provider.network?.link, .wired)
    stop()
    bridge.networkStatusChange(connected: false, connectionType: "wifi")
    XCTAssertEqual(bridge.provider.network?.link, .offline)
    XCTAssertEqual(changes.count, 3)
  }

  @MainActor func testLifecycleReactNative() async throws {
    let link = try XCTUnwrap(URL(string: "example://open"))
    let bridge = ReactNativeLifecycle(
      initialState: "other", trackURLs: false, trackMemoryWarnings: false)
    var events: [LifecycleSession.Event] = []
    let stop = bridge.provider.observe { events.append($0) }
    bridge.url(link)
    bridge.memoryWarning()
    XCTAssertTrue(events.isEmpty)
    let at = Date(timeIntervalSince1970: 5)
    bridge.change("inactive", at: at)
    XCTAssertEqual(events, [.phase(previous: .unknown, current: .inactive, time: at)])
    bridge.connectivity(status: 204)
    XCTAssertEqual(bridge.provider.network?.connected, true)
    bridge.connectivity(status: nil)
    XCTAssertEqual(bridge.provider.network?.connected, false)
    stop()
    let enabled = ReactNativeLifecycle(initialState: "active")
    let unsubscribe = enabled.provider.observe { events.append($0) }
    enabled.url(link)
    enabled.memoryWarning()
    XCTAssertEqual(Array(events.suffix(2)), [.open(link), .memoryWarning])
    unsubscribe()
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  #if os(iOS)
    import UIKit
  #elseif os(macOS)
    import AppKit
  #endif
  extension HandsetTests {
    @MainActor func testAppleHandset() async throws {
      let session = AppleLifecycle(network: nil)
      let splash = SplashController.overlay(configuration: .init(fadeOut: .zero))
      try await splash.show()
      _ = MoleculeSplashScreen(splash).body.moleculeLifecycle(session.provider)
      try await splash.hide()
      #if os(macOS)
        NotificationCenter.default.post(
          name: NSApplication.didBecomeActiveNotification, object: nil)
        XCTAssertEqual(session.provider.phase, .active)
        session.destroy()
        NotificationCenter.default.post(
          name: NSApplication.didResignActiveNotification, object: nil)
        XCTAssertEqual(session.provider.phase, .active)
      #elseif os(iOS)
        NotificationCenter.default.post(
          name: UIApplication.didEnterBackgroundNotification, object: nil)
        XCTAssertEqual(session.provider.phase, .background)
        session.destroy()
        let field = UITextField()
        let scroll = UIScrollView()
        let keyboard = AppleKeyboard(field: field, scroll: scroll)
        try keyboard.provider.apply(.style(.dark))
        XCTAssertEqual(field.keyboardAppearance, .dark)
        try keyboard.provider.apply(.scroll(enabled: false, padding: 12))
        XCTAssertFalse(scroll.isScrollEnabled)
        keyboard.destroy()
        XCTAssertTrue(scroll.isScrollEnabled)
        let host = AppleStatusBarHost(content: UIViewController(), theme: MoleculeTheme())
        try host.provider.apply(.style(.light))
        try host.provider.apply(.visible(false, .none))
        XCTAssertTrue(host.prefersStatusBarHidden)
        XCTAssertEqual(host.preferredStatusBarStyle, .lightContent)
      #endif
    }
  }
#endif
