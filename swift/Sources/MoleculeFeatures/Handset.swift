import Foundation
import MoleculeCore

extension DeviceBonds {
  public static let keyboard = Bond<any KeyboardProvider>("keyboard")
  public static let statusBar = Bond<any StatusBarProvider>("status-bar")
  public static let splashScreen = Bond<any SplashProvider>("splash-screen")
  public static let lifecycle = Bond<any LifecycleProvider>("lifecycle")
}

@MainActor private final class HandsetSignal<Value> {
  private var observers: [UUID: (Value) -> Void] = [:]
  func observe(_ action: @escaping (Value) -> Void) -> @MainActor () -> Void {
    let id = UUID()
    observers[id] = action
    return { [weak self] in self?.observers[id] = nil }
  }
  func send(_ value: Value) {
    for observer in Array(observers.values) { observer(value) }
  }
  func removeAll() { observers.removeAll() }
}

@MainActor public protocol KeyboardProvider: Sendable {
  var state: KeyboardSession.State { get }
  var capabilities: Set<KeyboardSession.Capability> { get }
  func apply(_ command: KeyboardSession.Command) throws
  func observe(_ action: @escaping (KeyboardSession.Event) -> Void) -> @MainActor () -> Void
}

@MainActor public final class KeyboardSession: KeyboardProvider {
  public enum Capability: Sendable, CaseIterable {
    case show, hide, resize, style, accessory, scroll
  }
  public enum Resize: String, Sendable { case body, native, ionic, none }
  public enum Style: String, Sendable {
    case dark, light
    case system = "default"
  }
  public enum Command: Sendable, Equatable {
    case show, hide
    case resize(Resize)
    case style(Style)
    case accessory(visible: Bool)
    case scroll(enabled: Bool, padding: Double)
    var capability: Capability {
      switch self {
      case .show: .show
      case .hide: .hide
      case .resize: .resize
      case .style: .style
      case .accessory: .accessory
      case .scroll: .scroll
      }
    }
  }
  public struct State: Sendable, Equatable {
    public fileprivate(set) var height, screenHeight: Double
    public var visible: Bool { height > 0 }
  }
  public struct Event: Sendable, Equatable {
    public enum Kind: Sendable { case show, hide, height }
    public let kind: Kind
    public let state: State
    public let duration: Duration?
    public let curve: String?
  }
  public private(set) var state: State
  public let capabilities: Set<Capability>
  private let execute: (Command) throws -> Void
  private let events = HandsetSignal<Event>()
  public init(
    screenHeight: Double, capabilities: Set<Capability>, execute: @escaping (Command) throws -> Void
  ) {
    state = State(height: 0, screenHeight: max(0, screenHeight))
    self.capabilities = capabilities
    self.execute = execute
  }
  public func apply(_ command: Command) throws {
    guard capabilities.contains(command.capability) else { throw DeviceError.unavailable }
    try execute(command)
  }
  public func toggle() throws { try apply(state.visible ? .hide : .show) }
  public func dismissOutsideInput(isEditingTarget: Bool) throws {
    if state.visible && !isEditingTarget { try apply(.hide) }
  }
  public func receive(
    height: Double, screenHeight: Double, duration: Duration? = nil, curve: String? = nil
  ) {
    guard height.isFinite, screenHeight.isFinite else { return }
    let prior = state
    state = State(height: max(0, height), screenHeight: max(0, screenHeight))
    guard prior.height != state.height else { return }
    let kind: Event.Kind = !state.visible ? .hide : prior.visible ? .height : .show
    events.send(.init(kind: kind, state: state, duration: duration, curve: curve))
  }
  public func observe(_ action: @escaping (Event) -> Void) -> @MainActor () -> Void {
    events.observe(action)
  }
}

/// Swift host adapter for the Capacitor keyboard command and notification contract.
@MainActor public struct CapacitorKeyboard {
  public enum Request: Sendable, Equatable {
    case show, hide
    case resize(String)
    case style(String)
    case accessoryVisible(Bool)
    case scrollDisabled(Bool)
  }
  public let provider: KeyboardSession
  public init(viewport: Double, ios: Bool = true, send: @escaping (Request) throws -> Void) {
    provider = KeyboardSession(
      screenHeight: viewport,
      capabilities: ios ? Set(KeyboardSession.Capability.allCases) : [.show, .hide]
    ) {
      switch $0 {
      case .show: try send(.show)
      case .hide: try send(.hide)
      case .resize(let mode): try send(.resize(mode.rawValue))
      case .style(let style): try send(.style(style.rawValue.uppercased()))
      case .accessory(let visible): try send(.accessoryVisible(visible))
      case .scroll(let enabled, _): try send(.scrollDisabled(!enabled))
      }
    }
  }
  public func willChange(keyboardHeight: Double, viewport: Double) {
    provider.receive(height: keyboardHeight, screenHeight: viewport)
  }
}

@MainActor public struct ReactNativeKeyboard {
  public let provider: KeyboardSession
  public init(screen: Double, dismiss: @escaping () throws -> Void) {
    provider = KeyboardSession(screenHeight: screen, capabilities: [.hide]) { _ in try dismiss() }
  }
  public func didChange(height: Double, screen: Double, durationMs: Int? = nil) {
    provider.receive(
      height: height, screenHeight: screen - max(0, height),
      duration: durationMs.map { .milliseconds($0) })
  }
}

@MainActor public protocol StatusBarProvider: Sendable {
  var state: StatusBarSession.State { get }
  var capabilities: Set<StatusBarSession.Capability> { get }
  func apply(_ command: StatusBarSession.Command) throws
}

@MainActor public final class StatusBarSession: StatusBarProvider {
  public enum Capability: Sendable, CaseIterable {
    case background, style, visibility, overlay, animation
  }
  public enum Style: String, Sendable {
    case dark, light
    case system = "default"
  }
  public enum Animation: String, Sendable { case none, fade, slide }
  public enum Command: Sendable, Equatable {
    case background(String)
    case style(Style)
    case visible(Bool, Animation)
    case overlay(Bool)
  }
  public struct State: Sendable, Equatable {
    public var background: String
    public var style: Style
    public var visible, overlays: Bool
    public var height: Double
    public init(
      background: String = "background", style: Style = .system, visible: Bool = true,
      overlays: Bool = false, height: Double = 0
    ) {
      self.background = background
      self.style = style
      self.visible = visible
      self.overlays = overlays
      self.height = max(0, height)
    }
  }
  public enum Preset: Sendable { case light, dark, transparent, hidden }
  public private(set) var state: State
  public let capabilities: Set<Capability>
  private let execute: (Command) throws -> Void
  public init(
    initial: State = State(), capabilities: Set<Capability>,
    execute: @escaping (Command) throws -> Void
  ) {
    state = initial
    self.capabilities = capabilities
    self.execute = execute
  }
  public func refresh(_ value: State) { state = value }
  public func apply(_ command: Command) throws {
    var next = state
    let supported: Bool
    switch command {
    case .background(let token):
      supported = capabilities.contains(.background)
      next.background = token
    case .style(let style):
      supported = capabilities.contains(.style)
      next.style = style
    case .visible(let value, let animation):
      supported =
        capabilities.contains(.visibility)
        && (animation == .none || capabilities.contains(.animation))
      next.visible = value
    case .overlay(let overlay):
      supported = capabilities.contains(.overlay)
      next.overlays = overlay
    }
    guard supported else { throw DeviceError.unavailable }
    try execute(command)
    state = next
  }
  public func configure(
    background: String? = nil, style: Style? = nil, visible: Bool? = nil, overlay: Bool? = nil,
    animation: Animation = .none
  ) throws {
    if let background, capabilities.contains(.background) { try apply(.background(background)) }
    if let style { try apply(.style(style)) }
    if let visible { try apply(.visible(visible, animation)) }
    if let overlay, capabilities.contains(.overlay) { try apply(.overlay(overlay)) }
  }
  public func preset(_ preset: Preset) throws {
    switch preset {
    case .hidden: try configure(visible: false)
    case .light:
      try configure(background: "background", style: .dark, visible: true, overlay: false)
    case .dark: try configure(background: "text", style: .light, visible: true, overlay: false)
    case .transparent:
      try configure(background: "transparent", style: .light, visible: true, overlay: true)
    }
  }
  public func match(_ token: String, in theme: MoleculeTheme) throws {
    guard let hex = theme.colors[token], hex.first == "#", hex.count == 7,
      let rgb = UInt32(hex.dropFirst(), radix: 16)
    else { throw DeviceError.invalidEvent }
    let luminance =
      0.299 * Double(rgb >> 16) + 0.587 * Double((rgb >> 8) & 255) + 0.114 * Double(rgb & 255)
    try configure(background: token, style: luminance > 127.5 ? .dark : .light)
  }
}

@MainActor public struct CapacitorStatusBar {
  public enum Request: Sendable, Equatable {
    case setStyle(String)
    case show(String)
    case hide(String)
    case background(String)
    case overlaysWebView(Bool)
  }
  public let provider: StatusBarSession
  public init(ios: Bool = true, send: @escaping (Request) throws -> Void) {
    provider = StatusBarSession(
      capabilities: ios
        ? [.style, .visibility, .overlay, .animation]
        : [.style, .visibility, .overlay, .background]
    ) {
      switch $0 {
      case .style(let style):
        try send(.setStyle(style == .light ? "DARK" : style == .dark ? "LIGHT" : "DEFAULT"))
      case .visible(let visible, let animation):
        try send(
          visible ? .show(animation.rawValue.uppercased()) : .hide(animation.rawValue.uppercased()))
      case .background(let token): try send(.background(token))
      case .overlay(let enabled): try send(.overlaysWebView(enabled))
      }
    }
  }
  public func info(visible: Bool, style: String, color: String? = nil, overlays: Bool? = nil) {
    var state = provider.state
    state.visible = visible
    state.style =
      style.uppercased() == "DARK" ? .light : style.uppercased() == "LIGHT" ? .dark : .system
    state.background = color ?? state.background
    state.overlays = overlays ?? state.overlays
    provider.refresh(state)
  }
}

@MainActor public struct ReactNativeStatusBar {
  public enum Request: Sendable, Equatable {
    case barStyle(String, Bool)
    case hidden(Bool, String)
    case background(String, Bool)
    case translucent(Bool)
  }
  public let provider: StatusBarSession
  public init(
    android: Bool = false, animated: Bool = true, height: Double = 0,
    send: @escaping (Request) throws -> Void
  ) {
    provider = StatusBarSession(
      initial: .init(height: height),
      capabilities: android
        ? Set(StatusBarSession.Capability.allCases) : [.style, .visibility, .animation]
    ) {
      switch $0 {
      case .style(let style):
        try send(.barStyle(style == .system ? "default" : style.rawValue + "-content", animated))
      case .visible(let shown, let animation): try send(.hidden(!shown, animation.rawValue))
      case .background(let token): try send(.background(token, animated))
      case .overlay(let enabled): try send(.translucent(enabled))
      }
    }
  }
}

@MainActor public protocol SplashProvider: Sendable {
  var state: SplashController.State { get }
  func show(options: SplashController.Options?) async throws
  func hide(fade: Duration?) async throws
}

@MainActor public final class SplashController: SplashProvider {
  public enum Scale: Sendable { case fill, aspectFill, aspectFit, center }
  public struct Options: Sendable, Equatable {
    public var autoHide: Bool
    public var duration, fadeIn, fadeOut: Duration
    public var background, spinnerColor: String
    public var spinner: Bool
    public var scale: Scale
    public init(
      autoHide: Bool = false, duration: Duration = .seconds(2), fadeIn: Duration = .zero,
      fadeOut: Duration = .milliseconds(200), background: String = "background",
      spinner: Bool = false, spinnerColor: String = "primary", scale: Scale = .aspectFit
    ) {
      self.autoHide = autoHide
      self.duration = max(.zero, duration)
      self.fadeIn = max(.zero, fadeIn)
      self.fadeOut = max(.zero, fadeOut)
      self.background = background
      self.spinner = spinner
      self.spinnerColor = spinnerColor
      self.scale = scale
    }
  }
  public struct State: Equatable, Sendable {
    public let visible, animating: Bool
  }
  public enum Action: Equatable, Sendable {
    case show(Options)
    case hide(Duration)
  }
  public private(set) var state: State
  public var configuration: Options
  public private(set) var pending: Set<String> = []
  public private(set) var autoHideError: (any Error)?
  private var timer: Task<Void, Never>?
  private let events = HandsetSignal<Action>()
  private let execute: @MainActor (Action) async throws -> Void
  private let schedulesHide: Bool
  public init(
    visible: Bool = false, configuration: Options = Options(), schedulesHide: Bool = true,
    execute: @escaping @MainActor (Action) async throws -> Void
  ) {
    self.state = State(visible: visible, animating: false)
    self.configuration = configuration
    self.execute = execute
    self.schedulesHide = schedulesHide
  }
  /// The SwiftUI overlay renders these transitions; animation completion bounds the operation.
  public static func overlay(configuration: Options = Options()) -> SplashController {
    SplashController(configuration: configuration) { action in
      let delay: Duration
      switch action {
      case .show(let options): delay = options.fadeIn
      case .hide(let fade): delay = fade
      }
      if delay > .zero { try await Task.sleep(for: delay) }
    }
  }
  public func observe(_ action: @escaping (Action) -> Void) -> @MainActor () -> Void {
    events.observe(action)
  }
  private func transition(_ action: Action, to visible: Bool) async throws {
    guard !state.animating else { throw DeviceError.invalidEvent }
    let prior = state
    state = State(visible: state.visible, animating: true)
    events.send(action)
    do {
      try await execute(action)
      state = State(visible: visible, animating: false)
    } catch {
      state = prior
      events.send(prior.visible ? .show(configuration) : .hide(.zero))
      throw error
    }
  }
  public func show(options: Options? = nil) async throws {
    let chosen = options ?? configuration
    try await transition(.show(chosen), to: true)
    timer?.cancel()
    timer = nil
    autoHideError = nil
    if schedulesHide && chosen.autoHide {
      timer = Task { [weak self] in
        do {
          try await Task.sleep(for: chosen.duration)
          try Task.checkCancellation()
          self?.timer = nil
          try await self?.hide(fade: chosen.fadeOut)
        } catch is CancellationError { return } catch { self?.autoHideError = error }
      }
    }
  }
  public func hide(fade: Duration? = nil) async throws {
    try await transition(.hide(max(.zero, fade ?? configuration.fadeOut)), to: false)
    timer?.cancel()
    timer = nil
  }
  public func startTask(_ id: String) { pending.insert(id) }
  public func completeTask(_ id: String) async throws {
    guard pending.remove(id) != nil, pending.isEmpty else { return }
    do { try await hide() } catch {
      pending.insert(id)
      throw error
    }
  }
  public func forceHide() async throws {
    try await hide()
    pending.removeAll()
  }
  public func reset() {
    pending.removeAll()
    timer?.cancel()
    timer = nil
  }
  public func hideWhenReady(_ ready: @MainActor () async throws -> Bool) async throws {
    if try await ready() { try await hide() }
  }
  public func whileLoading<T: Sendable>(
    minimum: Duration, operation: @MainActor () async throws -> T
  ) async throws -> T {
    let start = ContinuousClock.now
    let result: T
    do {
      result = try await operation()
      let remaining = minimum - start.duration(to: .now)
      if remaining > .zero { try await Task.sleep(for: remaining) }
    } catch {
      try await hide(fade: .zero)
      throw error
    }
    try await hide()
    return result
  }
}

@MainActor public struct CapacitorSplash {
  public let provider: SplashController
  public init(
    defaults: SplashController.Options = .init(),
    show: @escaping @MainActor (SplashController.Options) async throws -> Void,
    hide: @escaping @MainActor (Duration) async throws -> Void
  ) {
    provider = SplashController(configuration: defaults) { action in
      switch action {
      case .show(let options): try await show(options)
      case .hide(let fade): try await hide(fade)
      }
    }
  }
}

@MainActor public struct ReactNativeSplash {
  public let provider: SplashController
  public init(
    preventAutoHide: Bool = true, prevent: @escaping @MainActor () async throws -> Void,
    hide: @escaping @MainActor () async throws -> Void
  ) async throws {
    if preventAutoHide { try await prevent() }
    provider = SplashController(visible: true, schedulesHide: false) { action in
      switch action {
      case .show: try await prevent()
      case .hide: try await hide()
      }
    }
  }
}

@MainActor public protocol LifecycleProvider: Sendable {
  var phase: LifecycleSession.Phase { get }
  var network: NetworkStatus? { get }
  var battery: LifecycleSession.Battery? { get }
  var launch: LifecycleSession.Launch? { get }
  func observe(_ action: @escaping (LifecycleSession.Event) -> Void) -> @MainActor () -> Void
  func destroy()
}

@MainActor public final class LifecycleSession: LifecycleProvider {
  public enum Phase: String, Sendable { case active, inactive, background, unknown }
  public struct Battery: Sendable, Equatable {
    public let level: Double
    public let charging: Bool
    public let chargingTime, dischargingTime: Double?
    public init?(
      level: Double, charging: Bool, chargingTime: Double? = nil, dischargingTime: Double? = nil
    ) {
      guard (0...1).contains(level) else { return nil }
      self.level = level
      self.charging = charging
      self.chargingTime = chargingTime.flatMap { $0.isFinite ? $0 : nil }
      self.dischargingTime = dischargingTime.flatMap { $0.isFinite ? $0 : nil }
    }
  }
  public struct Launch: Sendable, Equatable {
    public let coldStart: Bool
    public let url: URL?
    public let notification: Data?
    public let extras: [String: String]
    public init(
      coldStart: Bool = true, url: URL? = nil, notification: Data? = nil,
      extras: [String: String] = [:]
    ) {
      self.coldStart = coldStart
      self.url = url
      self.notification = notification
      self.extras = extras
    }
  }
  public enum Event: Sendable, Equatable {
    case phase(previous: Phase, current: Phase, time: Date)
    case network(NetworkStatus)
    case battery(Battery)
    case open(URL)
    case memoryWarning, terminate
  }
  public private(set) var phase: Phase
  public private(set) var network: NetworkStatus?
  public private(set) var battery: Battery?
  public let launch: Launch?
  private let events = HandsetSignal<Event>()
  private var cleanup: [() -> Void] = []
  private var destroyed = false
  public init(phase: Phase = .unknown, launch: Launch? = nil) {
    self.phase = phase
    self.launch = launch
  }
  public func observe(_ action: @escaping (Event) -> Void) -> @MainActor () -> Void {
    events.observe(action)
  }
  public func onDestroy(_ cancel: @escaping () -> Void) {
    if destroyed { cancel() } else { cleanup.append(cancel) }
  }
  public func change(_ next: Phase, at date: Date = Date()) {
    guard !destroyed, next != phase else { return }
    let previous = phase
    phase = next
    events.send(.phase(previous: previous, current: next, time: date))
  }
  public func update(network value: NetworkStatus) {
    guard !destroyed, value != network else { return }
    network = value
    events.send(.network(value))
  }
  public func update(battery value: Battery?) {
    guard !destroyed, value != battery else { return }
    battery = value
    if let value { events.send(.battery(value)) }
  }
  public func open(_ url: URL) { if !destroyed { events.send(.open(url)) } }
  public func memoryWarning() { if !destroyed { events.send(.memoryWarning) } }
  public func terminate() {
    if !destroyed {
      events.send(.terminate)
      destroy()
    }
  }
  public func destroy() {
    guard !destroyed else { return }
    destroyed = true
    for cancel in cleanup { cancel() }
    cleanup.removeAll()
    events.removeAll()
  }
}

@MainActor public struct CapacitorLifecycle {
  public let provider: LifecycleSession
  public init(active: Bool = true, launchURL: URL? = nil) {
    provider = LifecycleSession(
      phase: active ? .active : .background, launch: .init(url: launchURL))
  }
  public func appStateChange(isActive: Bool, at date: Date = Date()) {
    provider.change(isActive ? .active : .background, at: date)
  }
  public func networkStatusChange(connected: Bool, connectionType: String) {
    let link: NetworkStatus.Link
    switch connectionType.lowercased() {
    case "wifi": link = .wifi
    case "cellular": link = .cellular
    case "ethernet": link = .wired
    case "none": link = .offline
    default: link = .other
    }
    provider.update(network: .init(link: connected ? link : .offline, expensive: link == .cellular))
  }
}

@MainActor public struct ReactNativeLifecycle {
  public let provider: LifecycleSession
  public let trackURLs, trackMemoryWarnings: Bool
  public init(
    initialState: String, launchURL: URL? = nil, trackURLs: Bool = true,
    trackMemoryWarnings: Bool = true
  ) {
    self.trackURLs = trackURLs
    self.trackMemoryWarnings = trackMemoryWarnings
    provider = LifecycleSession(
      phase: .init(rawValue: initialState) ?? .unknown, launch: .init(url: launchURL))
  }
  public func change(_ state: String, at date: Date = Date()) {
    provider.change(.init(rawValue: state) ?? .unknown, at: date)
  }
  public func url(_ url: URL) { if trackURLs { provider.open(url) } }
  public func memoryWarning() { if trackMemoryWarnings { provider.memoryWarning() } }
  public func connectivity(status: Int?) {
    provider.update(
      network: .init(link: status.map { (200..<300).contains($0) } == true ? .other : .offline))
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  /// A controllable in-app overlay. The operating system still owns the static launch screen.
  public struct MoleculeSplashScreen: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var unsubscribe: (@MainActor () -> Void)?
    @State private var visible: Bool
    @State private var options: SplashController.Options
    private let controller: SplashController
    private let image: Image?
    public init(_ controller: SplashController, image: Image? = nil) {
      self.controller = controller
      self.image = image
      _visible = State(initialValue: controller.state.visible)
      _options = State(initialValue: controller.configuration)
    }
    @ViewBuilder private func artwork(_ image: Image) -> some View {
      switch options.scale {
      case .center: image
      case .fill: image.resizable()
      case .aspectFill: image.resizable().scaledToFill()
      case .aspectFit: image.resizable().scaledToFit()
      }
    }
    private func transition(_ action: SplashController.Action) {
      let duration: Duration
      let next: Bool
      switch action {
      case .show(let chosen):
        options = chosen
        duration = chosen.fadeIn
        next = true
      case .hide(let fade):
        duration = fade
        next = false
      }
      let parts = duration.components
      let seconds = Double(parts.seconds) + Double(parts.attoseconds) / 1e18
      withAnimation(reduceMotion || seconds <= 0 ? nil : .easeInOut(duration: seconds)) {
        visible = next
      }
    }
    public var body: some View {
      ZStack {
        if visible {
          theme.color(options.background).ignoresSafeArea()
          if let image { artwork(image).accessibilityHidden(true) }
          if options.spinner {
            ProgressView().tint(theme.color(options.spinnerColor))
              .accessibilityLabel(t("splashScreen.loading", defaultValue: "Loading"))
          }
        }
      }.allowsHitTesting(visible)
        .accessibilityIdentifier("splash-screen")
        .onAppear {
          visible = controller.state.visible
          unsubscribe?()
          unsubscribe = controller.observe(transition)
        }
        .onDisappear {
          unsubscribe?()
          unsubscribe = nil
        }
    }
  }

  extension View {
    /// Call from a scene root to deliver deep links and scene changes to the same bond.
    public func moleculeLifecycle(_ provider: LifecycleSession) -> some View {
      modifier(HandsetScene(session: provider))
    }
  }

  private struct HandsetScene: ViewModifier {
    @Environment(\.scenePhase) private var phase
    let session: LifecycleSession
    func body(content: Content) -> some View {
      content.onOpenURL { url in session.open(url) }.onChange(of: phase, initial: true) {
        _, value in
        switch value {
        case .active: session.change(.active)
        case .inactive: session.change(.inactive)
        case .background: session.change(.background)
        @unknown default: session.change(.unknown)
        }
      }
    }
  }
#endif

#if os(iOS)
  import UIKit

  /// Retain the adapter for the lifetime of the input. Insets are scoped to this scroll view.
  @MainActor public final class AppleKeyboard: NSObject {
    private weak var field: UITextField?
    private weak var scroll: UIScrollView?
    private let originalInset: UIEdgeInsets
    private let originalAccessory: UIView?
    private let originalStyle: UIKeyboardAppearance
    private let originalScrolling: Bool
    private var padding: Double = 0
    private var resize: KeyboardSession.Resize = .native
    private var disposed = false
    public private(set) lazy var provider: KeyboardSession = {
      var capabilities: Set<KeyboardSession.Capability> = [.show, .hide, .style]
      if scroll != nil { capabilities.formUnion([.resize, .scroll]) }
      if originalAccessory != nil { capabilities.insert(.accessory) }
      return KeyboardSession(
        screenHeight: field?.window?.bounds.height ?? 0, capabilities: capabilities
      ) { [weak self] command in
        guard let self, !self.disposed, let field = self.field else {
          throw DeviceError.unavailable
        }
        switch command {
        case .show: guard field.becomeFirstResponder() else { throw DeviceError.denied }
        case .hide:
          if field.isFirstResponder && !field.resignFirstResponder() { throw DeviceError.denied }
        case .style(let style):
          field.keyboardAppearance = style == .light ? .light : style == .dark ? .dark : .default
          field.reloadInputViews()
        case .accessory(let visible):
          field.inputAccessoryView = visible ? self.originalAccessory : nil
          field.reloadInputViews()
        case .scroll(let enabled, let padding):
          guard let scroll = self.scroll else { throw DeviceError.unavailable }
          scroll.isScrollEnabled = enabled
          self.padding = max(0, padding)
          self.refreshInset()
        case .resize(let resize):
          guard resize == .native || resize == .none else { throw DeviceError.unavailable }
          self.resize = resize
          self.refreshInset()
        }
      }
    }()
    public init(field: UITextField, scroll: UIScrollView? = nil) {
      self.field = field
      self.scroll = scroll
      originalInset = scroll?.contentInset ?? .zero
      originalAccessory = field.inputAccessoryView
      originalStyle = field.keyboardAppearance
      originalScrolling = scroll?.isScrollEnabled ?? true
      super.init()
      for name in [
        UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardWillHideNotification,
      ] {
        NotificationCenter.default.addObserver(
          self, selector: #selector(changed(_:)), name: name, object: nil)
      }
    }
    private func refreshInset() {
      guard let scroll else { return }
      var inset = originalInset
      if resize == .native && provider.state.visible {
        inset.bottom += provider.state.height + padding
      }
      scroll.contentInset = inset
      if let field, field.isFirstResponder, field.isDescendant(of: scroll) {
        scroll.scrollRectToVisible(field.convert(field.bounds, to: scroll), animated: true)
      }
    }
    @objc private func changed(_ note: Notification) {
      guard let field, let window = field.window, field.isFirstResponder || provider.state.visible
      else { return }
      let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect ?? .zero
      let duration = note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double
      let curve = note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber
      let local = window.convert(frame, from: window.screen.coordinateSpace)
      let overlap =
        note.name == UIResponder.keyboardWillHideNotification
        ? 0 : window.bounds.intersection(local).height
      provider.receive(
        height: overlap, screenHeight: window.bounds.height - overlap,
        duration: duration.map { .seconds($0) }, curve: curve?.stringValue)
      refreshInset()
    }
    public func destroy() {
      guard !disposed else { return }
      disposed = true
      NotificationCenter.default.removeObserver(self)
      scroll?.contentInset = originalInset
      scroll?.isScrollEnabled = originalScrolling
      field?.inputAccessoryView = originalAccessory
      field?.keyboardAppearance = originalStyle
      field?.reloadInputViews()
    }
  }

  /// Embed the application's content controller to participate in UIKit status bar forwarding.
  @MainActor public final class AppleStatusBarHost: UIViewController {
    private let content: UIViewController
    private let theme: MoleculeTheme
    private let backdrop = UIView()
    private var style: UIStatusBarStyle = .default
    private var hidden = false
    private var transition: UIStatusBarAnimation = .none
    private var overlays = false
    public override var preferredStatusBarStyle: UIStatusBarStyle { style }
    public override var prefersStatusBarHidden: Bool { hidden }
    public override var preferredStatusBarUpdateAnimation: UIStatusBarAnimation { transition }
    public private(set) lazy var provider = StatusBarSession(
      capabilities: Set(StatusBarSession.Capability.allCases)
    ) { [weak self] command in
      guard let self else { throw DeviceError.unavailable }
      switch command {
      case .background(let token):
        guard token == "transparent" || self.theme.colors[token] != nil else {
          throw DeviceError.invalidEvent
        }
        self.backdrop.backgroundColor =
          token == "transparent" ? .clear : UIColor(self.theme.color(token))
      case .style(let value):
        self.style = value == .system ? .default : value == .light ? .lightContent : .darkContent
        self.setNeedsStatusBarAppearanceUpdate()
      case .visible(let shown, let animation):
        self.hidden = !shown
        self.transition = animation == .fade ? .fade : animation == .slide ? .slide : .none
        if animation == .none || UIAccessibility.isReduceMotionEnabled {
          self.setNeedsStatusBarAppearanceUpdate()
        } else {
          UIView.animate(withDuration: 0.25) { self.setNeedsStatusBarAppearanceUpdate() }
        }
      case .overlay(let overlay):
        self.overlays = overlay
        self.view.setNeedsLayout()
      }
    }
    public init(content: UIViewController, theme: MoleculeTheme) {
      self.content = content
      self.theme = theme
      super.init(nibName: nil, bundle: nil)
      backdrop.backgroundColor = UIColor(theme.color("background"))
    }
    @available(*, unavailable) required init?(coder: NSCoder) { return nil }
    public override func viewDidLoad() {
      super.viewDidLoad()
      addChild(content)
      view.addSubview(content.view)
      content.didMove(toParent: self)
      backdrop.isUserInteractionEnabled = false
      view.addSubview(backdrop)
    }
    public override func viewDidLayoutSubviews() {
      super.viewDidLayoutSubviews()
      let height =
        hidden
        ? 0
        : view.window?.windowScene?.statusBarManager?.statusBarFrame.height
          ?? view.safeAreaInsets.top
      backdrop.frame = CGRect(x: 0, y: 0, width: view.bounds.width, height: height)
      content.view.frame = view.bounds.inset(
        by: UIEdgeInsets(top: overlays ? 0 : height, left: 0, bottom: 0, right: 0))
      var state = provider.state
      state.height = height
      provider.refresh(state)
    }
  }
#elseif os(macOS)
  import AppKit
#endif

#if os(macOS) || os(iOS)
  /// Process notifications complement the scene modifier. Retain the adapter and call destroy on teardown.
  @MainActor public final class AppleLifecycle: NSObject {
    public let provider: LifecycleSession
    #if os(iOS)
      private let batteryEnabled = UIDevice.current.isBatteryMonitoringEnabled
    #endif
    public init(
      launch: LifecycleSession.Launch? = nil, network: (any DeviceNetwork)? = AppleNetwork()
    ) {
      provider = LifecycleSession(launch: launch)
      super.init()
      #if os(iOS)
        let names = [
          UIApplication.didBecomeActiveNotification, UIApplication.willResignActiveNotification,
          UIApplication.didEnterBackgroundNotification,
          UIApplication.willEnterForegroundNotification, UIApplication.willTerminateNotification,
          UIApplication.didReceiveMemoryWarningNotification,
          UIDevice.batteryLevelDidChangeNotification, UIDevice.batteryStateDidChangeNotification,
        ]
        UIDevice.current.isBatteryMonitoringEnabled = true
        updateBattery()
      #else
        let names = [
          NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification,
          NSApplication.didHideNotification, NSApplication.didUnhideNotification,
          NSApplication.willTerminateNotification,
        ]
      #endif
      for name in names {
        NotificationCenter.default.addObserver(
          self, selector: #selector(changed(_:)), name: name, object: nil)
      }
      provider.onDestroy { [weak self] in
        guard let self else { return }
        NotificationCenter.default.removeObserver(self)
        #if os(iOS)
          UIDevice.current.isBatteryMonitoringEnabled = self.batteryEnabled
        #endif
      }
      if let network {
        let task = Task { [weak provider] in
          for await status in network.changes() {
            guard let provider, !Task.isCancelled else { break }
            provider.update(network: status)
          }
        }
        provider.onDestroy { task.cancel() }
      }
    }
    #if os(iOS)
      private func updateBattery() {
        let device = UIDevice.current
        provider.update(
          battery: .init(
            level: Double(device.batteryLevel),
            charging: device.batteryState == .charging || device.batteryState == .full))
      }
    #endif
    @objc private func changed(_ note: Notification) {
      #if os(iOS)
        switch note.name {
        case UIApplication.didBecomeActiveNotification: provider.change(.active)
        case UIApplication.willResignActiveNotification,
          UIApplication.willEnterForegroundNotification:
          provider.change(.inactive)
        case UIApplication.didEnterBackgroundNotification: provider.change(.background)
        case UIApplication.willTerminateNotification: provider.terminate()
        case UIApplication.didReceiveMemoryWarningNotification: provider.memoryWarning()
        case UIDevice.batteryLevelDidChangeNotification, UIDevice.batteryStateDidChangeNotification:
          updateBattery()
        default: break
        }
      #else
        switch note.name {
        case NSApplication.didBecomeActiveNotification: provider.change(.active)
        case NSApplication.didResignActiveNotification, NSApplication.didUnhideNotification:
          provider.change(.inactive)
        case NSApplication.didHideNotification: provider.change(.background)
        case NSApplication.willTerminateNotification: provider.terminate()
        default: break
        }
      #endif
    }
    public func destroy() { provider.destroy() }
  }
#endif
