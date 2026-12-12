import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Owns the listener handles returned by an asynchronous platform bridge.
/// Disposing while the native listener is still attaching also releases its eventual handle.
@MainActor public final class HandsetSubscription<Value: Sendable> {
  public typealias Stop = @MainActor @Sendable () -> Void
  public typealias Callback = @MainActor @Sendable (Value) -> Void
  public typealias Register = @MainActor (@escaping Callback) async throws -> Stop
  private var stop: Stop?
  private var active = true
  private var job: Task<Void, Never>?
  public private(set) var error: Error?
  public init(register: @escaping Register, receive: @escaping Callback) {
    job = Task { [weak self] in
      guard self?.active == true else { return }
      do {
        let handle = try await register { [weak self] event in
          if self?.active == true { receive(event) }
        }
        guard let self, active else {
          handle()
          return
        }
        stop = handle
      } catch {
        if self?.active == true {
          self?.error = error
          self?.active = false
        }
      }
    }
  }
  public func ready() async throws {
    await job?.value
    if let error { throw error }
    if !active { throw CancellationError() }
  }
  public func cancel() {
    active = false
    job?.cancel()
    let handle = stop
    stop = nil
    handle?()
  }
  deinit {
    job?.cancel()
    if let stop { Task { @MainActor in stop() } }
  }
}

extension KeyboardSession {
  public struct Frame: Sendable {
    public let height, screen: Double
    public let duration: Duration?
    public let curve: String?
    public init(height: Double, screen: Double, duration: Duration? = nil, curve: String? = nil) {
      self.height = height
      self.screen = screen
      self.duration = duration
      self.curve = curve
    }
  }
  public enum Viewport: Sendable { case visibleArea, fullScreen }
  public func attach(_ viewport: Viewport, register: @escaping HandsetSubscription<Frame>.Register)
    -> HandsetSubscription<Frame>
  {
    HandsetSubscription(register: register) { [weak self] frame in
      let inset = viewport == .fullScreen ? max(0, frame.height) : 0
      self?.receive(
        height: frame.height, screenHeight: frame.screen - inset, duration: frame.duration,
        curve: frame.curve)
    }
  }
}
extension ReactNativeKeyboard {
  /// Only a focused text input can open the system keyboard on this host.
  public func toggle() throws {
    if provider.state.visible { try provider.apply(.hide) }
  }
  public func attach(_ register: @escaping HandsetSubscription<KeyboardSession.Frame>.Register)
    -> HandsetSubscription<KeyboardSession.Frame>
  {
    provider.attach(.fullScreen, register: register)
  }
}
extension CapacitorKeyboard {
  public func attach(_ register: @escaping HandsetSubscription<KeyboardSession.Frame>.Register)
    -> HandsetSubscription<KeyboardSession.Frame>
  {
    provider.attach(.visibleArea, register: register)
  }
}

extension CapacitorStatusBar {
  public init(
    ios: Bool = true, initial: StatusBarSession.State, send: @escaping (Request) throws -> Void
  ) {
    self.init(ios: ios, send: send)
    provider.refresh(initial)
  }
  /// Send only supported options and preserve caller order for host animations.
  public func configure(
    background: String? = nil, style: StatusBarSession.Style? = nil, visible: Bool? = nil,
    overlay: Bool? = nil, animation: StatusBarSession.Animation = .none
  ) throws {
    try provider.configure(
      background: background, style: style, visible: visible, overlay: overlay,
      animation: provider.capabilities.contains(.animation) ? animation : .none)
  }
}
extension ReactNativeStatusBar {
  public init(
    android: Bool = false, animated: Bool = true, height: Double = 0,
    initialStyle: StatusBarSession.Style?, initialBackground: String? = nil,
    send: @escaping (Request) throws -> Void
  ) throws {
    self.init(android: android, animated: animated, height: height, send: send)
    if let style = initialStyle { try provider.apply(.style(style)) }
    if android, let color = initialBackground { try provider.apply(.background(color)) }
  }
}

public struct SplashCapabilities: Sendable, Equatable {
  public let spinnerSupported, configurable, dynamicBackground: Bool
}
extension CapacitorSplash {
  public var capabilities: SplashCapabilities {
    .init(spinnerSupported: true, configurable: true, dynamicBackground: false)
  }
  public func configure(
    autoHide: Bool? = nil, duration: Duration? = nil, fadeIn: Duration? = nil,
    fadeOut: Duration? = nil
  ) {
    if let autoHide { provider.configuration.autoHide = autoHide }
    if let duration { provider.configuration.duration = max(.zero, duration) }
    if let fadeIn { provider.configuration.fadeIn = max(.zero, fadeIn) }
    if let fadeOut { provider.configuration.fadeOut = max(.zero, fadeOut) }
  }
}
extension ReactNativeSplash {
  public var capabilities: SplashCapabilities {
    .init(spinnerSupported: false, configurable: false, dynamicBackground: false)
  }
}

extension LifecycleSession {
  func receiveNetwork(connected: Bool, kind: String) {
    let link: NetworkStatus.Link
    switch kind.lowercased() {
    case "wifi": link = .wifi
    case "ethernet": link = .wired
    case "cellular": link = .cellular
    case "none": link = .offline
    default: link = .other
    }
    update(
      network: .init(
        link: connected ? link : .offline, expensive: connected && link == .cellular))
  }

  public enum Signal: Sendable {
    case phase(String)
    case active(Bool)
    case network(connected: Bool, kind: String)
    case battery(Battery?)
    case open(URL)
    case warning, terminate
  }
  public func attach(
    trackURLs: Bool = true, trackWarnings: Bool = true,
    register: @escaping HandsetSubscription<Signal>.Register
  ) -> HandsetSubscription<Signal> {
    let source = HandsetSubscription<Signal>(register: register) { [weak self] signal in
      guard let self else { return }
      switch signal {
      case .phase(let phase): change(Phase(rawValue: phase) ?? .unknown)
      case .active(let active): change(active ? .active : .background)
      case .network(let connected, let kind):
        receiveNetwork(connected: connected, kind: kind)
      case .open(let url): if trackURLs { open(url) }
      case .battery(let battery): update(battery: battery)
      case .warning: if trackWarnings { memoryWarning() }
      case .terminate: terminate()
      }
    }
    onDestroy { source.cancel() }
    return source
  }
}

extension ReactNativeLifecycle {
  public func attach(_ register: @escaping HandsetSubscription<LifecycleSession.Signal>.Register)
    -> HandsetSubscription<LifecycleSession.Signal>
  {
    provider.attach(trackURLs: trackURLs, trackWarnings: trackMemoryWarnings, register: register)
  }

  /// Explicit connectivity probe. No user credentials or shared cookies are sent by HTTPClient.
  public func checkConnectivity(
    at endpoint: URL, timeout: TimeInterval = 5, transport: any HTTPTransport = HTTPClient()
  ) async throws -> Bool {
    guard
      endpoint.scheme == "https"
        || (endpoint.scheme == "http"
          && ["127.0.0.1", "localhost", "[::1]"].contains(endpoint.host)),
      endpoint.host != nil, endpoint.user == nil, endpoint.password == nil, timeout.isFinite,
      timeout > 0
    else { throw URLError(.badURL) }
    var request = URLRequest(
      url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
    request.httpMethod = "HEAD"
    let status: Int?
    do { status = try await transport.send(request).status } catch is CancellationError {
      throw CancellationError()
    } catch { status = nil }
    try Task.checkCancellation()
    connectivity(status: status)
    return status.map { (200..<300).contains($0) } ?? false
  }
}

extension CapacitorFeedback {
  public struct Capabilities: Sendable, Equatable {
    public let supported, impactFeedback, notificationFeedback, selectionFeedback,
      customPatterns: Bool
  }
  public var capabilities: Capabilities {
    .init(
      supported: supported, impactFeedback: supported, notificationFeedback: supported,
      selectionFeedback: supported, customPatterns: supported)
  }
}
