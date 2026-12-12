import Foundation
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif
#if canImport(LocalAuthentication)
  import LocalAuthentication
#endif

extension DeviceBonds {
  public static let share = Bond<any DeviceShare>("share")
  public static let platform = Bond<HostPlatform>("platform")
}

// MARK: - Platform detection and app initialization
public struct HostPlatform: Sendable, Equatable {
  public enum Kind: String, Sendable, CaseIterable {
    case web, ios, android, electron, macos, windows, linux
  }
  public let platform: Kind
  public let isDevelopment, isProduction: Bool
  public let userAgent, appVersion: String?
  public var isNative: Bool { platform != .web }
  public var isWeb: Bool { platform == .web }
  public var isMobile: Bool { platform == .ios || platform == .android }
  public var isDesktop: Bool { isNative && !isMobile }
  public init(
    _ platform: Kind, userAgent: String? = nil, appVersion: String? = nil,
    isDevelopment: Bool = false, isProduction: Bool = false
  ) {
    self.platform = platform
    self.userAgent = userAgent
    self.appVersion = appVersion
    self.isDevelopment = isDevelopment
    self.isProduction = isProduction
  }
  public static var current: Self {
    #if os(iOS)
      let kind = Kind.ios
    #elseif os(macOS)
      let kind = Kind.macos
    #elseif os(Linux)
      let kind = Kind.linux
    #elseif os(Windows)
      let kind = Kind.windows
    #elseif os(Android)
      let kind = Kind.android
    #else
      let kind = Kind.web
    #endif
    #if DEBUG
      let development = true
    #else
      let development = false
    #endif
    return Self(
      kind, userAgent: ProcessInfo.processInfo.operatingSystemVersionString,
      appVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
      isDevelopment: development, isProduction: !development)
  }
  /// In a browser, a mobile user agent alone is insufficient to identify a native host.
  public static func detect(
    capacitor: String? = nil, electron: Bool = false, product: String? = nil,
    userAgent: String = "", environment: [String: String] = [:]
  ) -> Self {
    let agent = userAgent.lowercased()
    let kind: Kind
    if capacitor == "ios" {
      kind = .ios
    } else if capacitor == "android" {
      kind = .android
    } else if electron {
      kind =
        agent.contains("mac")
        ? .macos : agent.contains("win") ? .windows : agent.contains("linux") ? .linux : .electron
    } else if product == "ReactNative",
      agent.contains("ios") || agent.contains("iphone") || agent.contains("ipad")
    {
      kind = .ios
    } else if product == "ReactNative", agent.contains("android") {
      kind = .android
    } else {
      kind = .web
    }
    return .init(
      kind, userAgent: userAgent, appVersion: environment["npm_package_version"],
      isDevelopment: environment["NODE_ENV"] == "development",
      isProduction: environment["NODE_ENV"] == "production")
  }
  public func matches(_ platforms: Kind...) -> Bool { platforms.contains(platform) }
  public func onPlatform<T>(_ handlers: [Kind: () -> T], default fallback: () -> T) -> T {
    if let handler = handlers[platform] { return handler() }
    return fallback()
  }
}
@MainActor public final class PlatformLaunch {
  public struct State: Sendable, Equatable {
    public fileprivate(set) var ready = false, deviceReady = false, pushReady = false
    public fileprivate(set) var warning: String?
  }
  public private(set) var state = State() {
    didSet { for sink in observers.values { sink.yield(state) } }
  }
  private var observers = [UUID: AsyncStream<State>.Continuation]()
  private var links: Task<Void, Never>?
  private var initializing = false
  private var generation = UUID()
  public init() {}
  public func changes() -> AsyncStream<State> {
    let (stream, sink) = AsyncStream<State>.makeStream()
    let id = UUID()
    observers[id] = sink
    sink.yield(state)
    sink.onTermination = { [weak self] _ in Task { @MainActor in self?.observers[id] = nil } }
    return stream
  }
  public func initialize(
    deviceReady: () async throws -> Void, registerPush: (@MainActor () async throws -> Void)? = nil,
    launchURL: URL? = nil, deepLinks: AsyncStream<URL>? = nil,
    onLink: @escaping @MainActor (URL) -> Void, onReady: () -> Void
  ) async throws {
    guard !initializing, !state.ready else { return }
    initializing = true
    let session = generation
    defer { if session == generation { initializing = false } }
    do { try await deviceReady() } catch {
      if generation == session { state.warning = error.localizedDescription }
      throw error
    }
    guard session == generation else { throw CancellationError() }
    try Task.checkCancellation()
    state.deviceReady = true
    if let deepLinks {
      links = Task { @MainActor in
        for await url in deepLinks {
          if Task.isCancelled { return }
          onLink(url)
        }
      }
    }
    if let launchURL { onLink(launchURL) }
    do { try await registerPush?() } catch {
      if generation == session { state.warning = error.localizedDescription }
    }
    guard session == generation else { throw CancellationError() }
    if Task.isCancelled {
      links?.cancel()
      throw CancellationError()
    }
    state.pushReady = true
    state.ready = true
    onReady()
  }
  public func destroy() {
    generation = UUID()
    initializing = false
    links?.cancel()
    links = nil
    for observer in observers.values { observer.finish() }
    observers.removeAll()
    state = State()
  }
}

// MARK: - Badges
/// Bridge to the @capawesome/capacitor-badge operations, including count readback.
public protocol CapacitorBadgePlugin: Sendable {
  func get() async throws -> Int
  func set(count: Int) async throws
  func increase() async throws
  func decrease() async throws
  func clear() async throws
  func isSupported() async -> Bool
  func permission(request: Bool) async throws -> String
}
public actor CapacitorBadge: BadgeProvider {
  public nonisolated let maximum: Int? = nil
  private let plugin: (any CapacitorBadgePlugin)?
  private let fallback: (any BadgeProvider)?
  private var cached = 0
  private var busy = false
  private var waiting = [CheckedContinuation<Void, Never>]()
  public init(plugin: (any CapacitorBadgePlugin)? = nil, fallback: (any BadgeProvider)? = nil) {
    self.plugin = plugin
    self.fallback = fallback
  }
  public nonisolated static func permission(_ display: String) -> BadgePermission {
    switch display {
    case "granted": return .granted
    case "denied": return .denied
    case "prompt", "prompt-with-rationale": return .prompt
    default: return .unsupported
    }
  }
  public func permission() async -> BadgePermission {
    guard let plugin else { return await fallback?.permission() ?? .unsupported }
    guard await plugin.isSupported(), let display = try? await plugin.permission(request: false)
    else { return .unsupported }
    return Self.permission(display)
  }
  public func requestPermission() async throws -> BadgePermission {
    guard let plugin else { return try await fallback?.requestPermission() ?? .unsupported }
    guard await plugin.isSupported() else { return .unsupported }
    return Self.permission(try await plugin.permission(request: true))
  }
  private func acquire() async {
    if busy { await withCheckedContinuation { waiting.append($0) } } else { busy = true }
  }
  private func release() {
    if waiting.isEmpty { busy = false } else { waiting.removeFirst().resume() }
  }
  private func read() async throws -> Int {
    if let plugin { cached = max(0, try await plugin.get()) }
    return cached
  }
  private func set(_ count: Int) async throws {
    let value = max(0, count)
    if let plugin {
      if value == 0 { try await plugin.clear() } else { try await plugin.set(count: value) }
    } else if let fallback {
      try await fallback.display(value)
    } else {
      throw DeviceError.unavailable
    }
    cached = value
  }
  public func display(_ count: Int) async throws {
    await acquire()
    defer { release() }
    try Task.checkCancellation()
    try await set(count)
  }
  public func count() async throws -> Int {
    await acquire()
    defer { release() }
    return try await read()
  }
  public func state() async throws -> BadgeState {
    .init(count: try await count(), permission: await permission())
  }
  public func clear() async throws { try await display(0) }
  @discardableResult public func increment(_ amount: Int = 1) async throws -> Int {
    try await change(amount)
  }
  @discardableResult public func decrement(_ amount: Int = 1) async throws -> Int {
    try await change(amount == Int.min ? .max : -amount)
  }
  private func change(_ amount: Int) async throws -> Int {
    await acquire()
    defer { release() }
    try Task.checkCancellation()
    if let plugin, amount == 1 {
      try await plugin.increase()
      return try await read()
    }
    let current = try await read()
    if let plugin, amount == -1, current > 1 {
      try await plugin.decrease()
      return try await read()
    }
    let (next, overflow) = current.addingReportingOverflow(amount)
    try await set(overflow ? .max : next)
    return cached
  }
}

// MARK: - Biometric prompts
public struct BiometricPrompt: Sendable {
  public enum Failure: String, Error, Sendable {
    case userCancel = "user_cancel"
    case userFallback = "user_fallback"
    case systemCancel = "system_cancel"
    case lockout
    case notEnrolled = "biometric_not_enrolled"
    case unavailable = "biometric_not_available"
    case unknown
  }
  public struct Availability: Sendable {
    public enum Reason: String, Sendable {
      case noHardware = "no_hardware"
      case notEnrolled = "not_enrolled"
      case notAvailable = "not_available"
      case permissionDenied = "permission_denied"
    }
    public let biometric: BiometricKind, available: Bool, enrolled: Bool, reason: Reason?
    public var description: String {
      switch biometric {
      case .face: return t("biometrics.face", defaultValue: "Face recognition")
      case .fingerprint: return t("biometrics.fingerprint", defaultValue: "Fingerprint")
      case .iris: return t("biometrics.iris", defaultValue: "Iris recognition")
      case .unavailable: return t("biometrics.unavailable", defaultValue: "Biometrics unavailable")
      }
    }
    public init(biometric: BiometricKind, available: Bool, enrolled: Bool, reason: Reason? = nil) {
      self.biometric = biometric
      self.available = available
      self.enrolled = enrolled
      self.reason = reason
    }
  }
  public struct Outcome: Sendable, Equatable {
    public let errorCode: Failure?, errorMessage: String?
    public var success: Bool { errorCode == nil }
    public init(errorCode: Failure? = nil, errorMessage: String? = nil) {
      self.errorCode = errorCode
      self.errorMessage = errorMessage
    }
  }
  public let reason: String, allowDeviceCredential: Bool, cancelTitle: String?,
    fallbackTitle: String?
  public init(
    reason: String, allowDeviceCredential: Bool = false, cancelTitle: String? = nil,
    fallbackTitle: String? = nil
  ) {
    self.reason = reason
    self.allowDeviceCredential = allowDeviceCredential
    self.cancelTitle = cancelTitle
    self.fallbackTitle = fallbackTitle
  }
  @MainActor public static func availability(_ provider: any DeviceAuthentication) -> Availability {
    if let detail = provider as? any BiometricDetails { return detail.availability }
    let kind = provider.biometric
    return .init(
      biometric: kind, available: kind != .unavailable, enrolled: kind != .unavailable,
      reason: kind == .unavailable ? .notAvailable : nil)
  }
  @MainActor public func authenticate(using provider: any DeviceAuthentication) async -> Outcome {
    guard !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return .init(
        errorCode: .unknown,
        errorMessage: t("biometrics.reason", defaultValue: "A reason is required."))
    }
    let availability = Self.availability(provider)
    guard availability.available || (allowDeviceCredential && provider.isSecure) else {
      return .init(
        errorCode: availability.reason == .notEnrolled
          ? .notEnrolled : availability.enrolled ? .lockout : .unavailable,
        errorMessage: availability.description)
    }
    do {
      let success: Bool
      if let detail = provider as? any BiometricDetails {
        success = try await detail.evaluate(self)
      } else {
        success = try await provider.authenticate(
          reason: reason, allowPasscode: allowDeviceCredential)
      }
      return .init(errorCode: success ? nil : .unknown)
    } catch {
      let failure: Failure
      if let specific = error as? Failure {
        failure = specific
      } else if error is CancellationError {
        failure = .systemCancel
      } else {
        failure = Self.failure(for: error)
      }
      return .init(errorCode: failure, errorMessage: error.localizedDescription)
    }
  }
  public static func failure(for error: Error) -> Failure {
    #if canImport(LocalAuthentication)
      if let error = error as? LAError {
        switch error.code {
        case .userCancel: return .userCancel
        case .userFallback: return .userFallback
        case .appCancel, .systemCancel: return .systemCancel
        case .biometryLockout: return .lockout
        case .biometryNotEnrolled: return .notEnrolled
        case .biometryNotAvailable, .passcodeNotSet: return .unavailable
        default: return .unknown
        }
      }
    #endif
    return .unknown
  }
}
@MainActor public protocol BiometricDetails: DeviceAuthentication {
  var availability: BiometricPrompt.Availability { get }
  func evaluate(_ prompt: BiometricPrompt) async throws -> Bool
}
#if canImport(LocalAuthentication)
  extension AppleAuthentication: BiometricDetails {
    public var availability: BiometricPrompt.Availability {
      let context = LAContext()
      var error: NSError?
      let available = context.canEvaluatePolicy(
        .deviceOwnerAuthenticationWithBiometrics, error: &error)
      var reason: BiometricPrompt.Availability.Reason?
      var enrolled = available
      if !available {
        switch error?.code {
        case LAError.Code.biometryNotEnrolled.rawValue: reason = .notEnrolled
        case LAError.Code.biometryNotAvailable.rawValue: reason = .noHardware
        case LAError.Code.biometryLockout.rawValue:
          reason = .notAvailable
          enrolled = true
        default: reason = .notAvailable
        }
      }
      return .init(biometric: biometric, available: available, enrolled: enrolled, reason: reason)
    }
    public func evaluate(_ prompt: BiometricPrompt) async throws -> Bool {
      let context = LAContext()
      context.localizedCancelTitle = prompt.cancelTitle
      context.localizedFallbackTitle = prompt.fallbackTitle
      let policy: LAPolicy =
        prompt.allowDeviceCredential
        ? .deviceOwnerAuthentication : .deviceOwnerAuthenticationWithBiometrics
      return try await withCheckedThrowingContinuation { continuation in
        context.evaluatePolicy(policy, localizedReason: prompt.reason) { success, error in
          if let error {
            continuation.resume(throwing: error)
          } else {
            continuation.resume(returning: success)
          }
        }
      }
    }
  }
#endif
// MARK: - Clipboard adapters
public struct ClipboardPayload: Sendable, Equatable {
  public struct Image: Sendable, Equatable {
    public let mimeType: String, data: Data
    public var dataURL: String { "data:" + mimeType + ";base64," + data.base64EncodedString() }
    public init(mimeType: String, data: Data) throws {
      guard mimeType.hasPrefix("image/"), !mimeType.contains(","), !mimeType.contains(";"),
        !data.isEmpty
      else { throw DeviceError.invalidEvent }
      self.mimeType = mimeType
      self.data = data
    }
    public init(dataURL: String) throws {
      let parts = dataURL.components(separatedBy: ";base64,")
      guard parts.count == 2, parts[0].hasPrefix("data:"), let bytes = Data(base64Encoded: parts[1])
      else { throw DeviceError.invalidEvent }
      try self.init(mimeType: String(parts[0].dropFirst(5)), data: bytes)
    }
  }
  public var text: String?, html: String?, image: Image?
  public init(text: String? = nil, html: String? = nil, image: Image? = nil) {
    self.text = text
    self.html = html
    self.image = image
  }
  public var hasContent: Bool { !(text ?? "").isEmpty || !(html ?? "").isEmpty || image != nil }
  public var types: [String] {
    var result = [String]()
    if text != nil { result.append("text/plain") }
    if html != nil { result.append("text/html") }
    if let image { result.append(image.mimeType) }
    return result
  }
  public func selecting(_ preferred: Set<String>?) -> Self {
    guard let preferred else { return self }
    return .init(
      text: preferred.contains("text/plain") ? text : nil,
      html: preferred.contains("text/html") ? html : nil,
      image: image.flatMap { preferred.contains($0.mimeType) ? $0 : nil })
  }
}
@MainActor public protocol RichPasteboard: DeviceClipboard {
  func readImage() -> ClipboardPayload.Image?
  func writeItem(_ item: ClipboardPayload) throws
}
@MainActor public struct ReactNativeClipboard: DeviceClipboard {
  public struct Change: Sendable, Equatable {
    public let hasContent: Bool
    public var types: [String] { hasContent ? ["text/plain"] : [] }
  }
  private let clipboard: any DeviceClipboard
  public let pollForChanges: Bool, pollInterval: Duration
  public init(
    _ clipboard: any DeviceClipboard, pollForChanges: Bool = false,
    pollInterval: Duration = .seconds(1)
  ) {
    self.clipboard = clipboard
    self.pollForChanges = pollForChanges
    self.pollInterval = pollInterval
  }
  public var supportsImages: Bool { clipboard is any RichPasteboard }
  public func write(_ item: ClipboardPayload) throws {
    if let string = item.text ?? item.html {
      try clipboard.write(text: string, html: nil)
    } else if let image = item.image, let rich = clipboard as? any RichPasteboard {
      try rich.writeItem(.init(image: image))
    } else {
      throw DeviceError.unavailable
    }
  }
  public func write(text: String, html: String?) throws { try write(.init(text: text, html: html)) }
  public func writeHTML(_ html: String) throws { try write(.init(html: html)) }
  public func readText() -> String? { clipboard.readText() }
  public func readHTML() -> String? { nil }
  public func readImage() -> ClipboardPayload.Image? {
    (clipboard as? any RichPasteboard)?.readImage()
  }
  public func clear() { clipboard.clear() }
  public var availableTypes: [String] {
    let text = readText()
    return ClipboardPayload(text: text?.isEmpty == false ? text : nil, image: readImage()).types
  }
  /// Polling is opt-in. Stream events never carry clipboard contents.
  public func changes() -> AsyncStream<Change> {
    let (stream, sink) = AsyncStream<Change>.makeStream()
    guard pollForChanges, pollInterval > .zero else {
      sink.finish()
      return stream
    }
    let timer = Task { @MainActor in
      var previous = ""
      while !Task.isCancelled {
        do { try await Task.sleep(for: pollInterval) } catch { break }
        let current = readText() ?? ""
        if previous != current {
          previous = current
          sink.yield(.init(hasContent: !current.isEmpty))
        }
      }
      sink.finish()
    }
    sink.onTermination = { _ in timer.cancel() }
    return stream
  }
}
@MainActor public struct WebClipboard: DeviceClipboard {
  private let clipboard: (any DeviceClipboard)?
  private let legacyCopy: (@MainActor (String) -> Bool)?
  public init(
    _ clipboard: (any DeviceClipboard)?, legacyCopyFallback: Bool = true,
    legacyCopy: (@MainActor (String) -> Bool)? = nil
  ) {
    self.clipboard = clipboard
    self.legacyCopy = legacyCopyFallback ? legacyCopy : nil
  }
  public var canRead: Bool { clipboard != nil }
  public var canWrite: Bool { clipboard != nil || legacyCopy != nil }
  public var supportsImages: Bool { clipboard is any RichPasteboard }
  public func write(_ content: ClipboardPayload) throws {
    if content.image != nil {
      guard let rich = clipboard as? any RichPasteboard else { throw DeviceError.unavailable }
      try rich.writeItem(content)
      return
    }
    try write(text: content.text ?? "", html: content.html)
  }
  public func write(text: String, html: String?) throws {
    if let clipboard {
      do {
        try clipboard.write(text: text, html: html)
        return
      } catch {
        guard html == nil, let legacyCopy, legacyCopy(text) else { throw error }
        return
      }
    }
    guard legacyCopy?(text) == true else { throw DeviceError.unavailable }
  }
  public func writeHTML(_ html: String, fallback: String? = nil) throws {
    try write(
      text: fallback
        ?? html.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression),
      html: html)
  }
  public func read(preferred: Set<String>? = nil) -> ClipboardPayload {
    let content = ClipboardPayload(
      text: readText(), html: readHTML(), image: (clipboard as? any RichPasteboard)?.readImage())
    let selected = content.selecting(preferred)
    return selected.types.isEmpty ? .init(text: content.text) : selected
  }
  public func readText() -> String? { clipboard?.readText() }
  public func readHTML() -> String? { clipboard?.readHTML() }
  public func clear() { if let clipboard { clipboard.clear() } else { _ = legacyCopy?("") } }
}
#if os(macOS)
  import AppKit
  @MainActor public final class AppleRichPasteboard: RichPasteboard {
    private let board: NSPasteboard
    private let clipboard: AppleClipboard
    public init(_ board: NSPasteboard = .general) {
      self.board = board
      clipboard = AppleClipboard(board: board)
    }
    public func readText() -> String? { clipboard.readText() }
    public func readHTML() -> String? { clipboard.readHTML() }
    public func clear() { clipboard.clear() }
    public func write(text: String, html: String?) throws {
      try clipboard.write(text: text, html: html)
    }
    public func readImage() -> ClipboardPayload.Image? {
      for (type, mime) in [
        (NSPasteboard.PasteboardType.png, "image/png"), (.init("public.jpeg"), "image/jpeg"),
      ] {
        if let bytes = board.data(forType: type) { return try? .init(mimeType: mime, data: bytes) }
      }
      return nil
    }
    public func writeItem(_ item: ClipboardPayload) throws {
      let value = NSPasteboardItem()
      if let text = item.text { value.setString(text, forType: .string) }
      if let html = item.html { value.setString(html, forType: .html) }
      if let image = item.image {
        guard ["image/png", "image/jpeg"].contains(image.mimeType) else {
          throw DeviceError.unavailable
        }
        value.setData(
          image.data, forType: image.mimeType == "image/png" ? .png : .init("public.jpeg"))
      }
      clear()
      guard board.writeObjects([value]) else { throw DeviceError.unavailable }
    }
  }
#elseif os(iOS)
  import UIKit
  import UniformTypeIdentifiers
  @MainActor public struct AppleRichPasteboard: RichPasteboard {
    private let clipboard = AppleClipboard()
    public init() {}
    public func readText() -> String? { clipboard.readText() }
    public func readHTML() -> String? { clipboard.readHTML() }
    public func clear() { clipboard.clear() }
    public func write(text: String, html: String?) throws {
      try clipboard.write(text: text, html: html)
    }
    public func readImage() -> ClipboardPayload.Image? {
      for type in [UTType.png, .jpeg] {
        if let bytes = UIPasteboard.general.data(forPasteboardType: type.identifier),
          let mime = type.preferredMIMEType
        {
          return try? .init(mimeType: mime, data: bytes)
        }
      }
      return nil
    }
    public func writeItem(_ item: ClipboardPayload) throws {
      var value = [String: Any]()
      if let text = item.text { value[UTType.plainText.identifier] = text }
      if let html = item.html { value[UTType.html.identifier] = Data(html.utf8) }
      if let image = item.image {
        guard let type = UTType(mimeType: image.mimeType), type.conforms(to: .image) else {
          throw DeviceError.unavailable
        }
        value[type.identifier] = image.data
      }
      UIPasteboard.general.setItems([value])
    }
  }
#endif

// MARK: - Connectivity
public struct NetworkConnection: Equatable, Sendable {
  public enum Kind: String, Sendable {
    case wifi, cellular, ethernet, bluetooth, vpn, other, none, unknown
    public var label: String {
      let fallback: String
      switch self {
      case .wifi: fallback = "Wi-Fi"
      case .vpn: fallback = "VPN"
      case .none: fallback = "Disconnected"
      default: fallback = rawValue.capitalized
      }
      return t("network." + rawValue, defaultValue: fallback)
    }
  }
  public enum Generation: String, Sendable {
    case second = "2g"
    case third = "3g"
    case fourth = "4g"
    case fifth = "5g"
    case unknown
  }
  public let connected: Bool, type: Kind, generation: Generation?, metered: Bool?, saveData: Bool
  public let airplaneMode: Bool?, downlink: Double?, uplink: Double?, rtt: Double?
  public var suitableForLargeDownload: Bool {
    connected && metered != true && !saveData && type != .cellular
  }
  public init(
    connected: Bool, type: Kind, generation: Generation? = nil, metered: Bool? = nil,
    saveData: Bool = false, airplaneMode: Bool? = nil, downlink: Double? = nil,
    uplink: Double? = nil, rtt: Double? = nil
  ) {
    self.connected = connected
    self.type = type
    self.generation = type == .cellular ? generation : nil
    self.metered = metered
    self.saveData = saveData
    self.airplaneMode = airplaneMode
    self.downlink = downlink
    self.uplink = uplink
    self.rtt = rtt
  }
  public init(_ status: NetworkStatus) {
    let type: Kind
    switch status.link {
    case .wifi: type = .wifi
    case .wired: type = .ethernet
    case .cellular: type = .cellular
    case .offline: type = .none
    case .other: type = .other
    }
    self.init(
      connected: status.connected, type: type, metered: status.expensive,
      saveData: status.constrained)
  }
  public var status: NetworkStatus {
    let link: NetworkStatus.Link
    if !connected {
      link = .offline
    } else {
      switch type {
      case .wifi: link = .wifi
      case .ethernet: link = .wired
      case .cellular: link = .cellular
      default: link = .other
      }
    }
    return .init(link: link, expensive: metered == true, constrained: saveData)
  }
  public struct Change: Sendable, Equatable {
    public let previous, current: NetworkConnection
    public var connectivityChanged: Bool { previous.connected != current.connected }
    public var connectionTypeChanged: Bool { previous.type != current.type }
    public var online: Bool { connectivityChanged && current.connected }
    public var offline: Bool { connectivityChanged && !current.connected }
  }
}
private func forwardHostEvents<Input: Sendable, Output: Sendable>(
  _ stream: AsyncStream<Input>, map: @escaping @Sendable (Input) -> Output
) -> AsyncStream<Output> {
  let (values, sink) = AsyncStream<Output>.makeStream()
  let producer = Task {
    for await input in stream {
      if Task.isCancelled { break }
      sink.yield(map(input))
    }
    sink.finish()
  }
  sink.onTermination = { _ in producer.cancel() }
  return values
}
public struct ReactNativeNetwork: DeviceNetwork {
  public struct NetInfo: Codable, Sendable {
    public struct Details: Codable, Sendable {
      public let cellularGeneration: String?, isConnectionExpensive: Bool?
      public init(cellularGeneration: String? = nil, isConnectionExpensive: Bool? = nil) {
        self.cellularGeneration = cellularGeneration
        self.isConnectionExpensive = isConnectionExpensive
      }
    }
    public let type: String, isConnected: Bool?, details: Details?
    public init(type: String, isConnected: Bool?, details: Details? = nil) {
      self.type = type
      self.isConnected = isConnected
      self.details = details
    }
    public var connection: NetworkConnection {
      let generation = details?.cellularGeneration.flatMap {
        $0.isEmpty ? nil : NetworkConnection.Generation(rawValue: $0) ?? .unknown
      }
      return .init(
        connected: isConnected ?? false, type: .init(rawValue: type) ?? .unknown,
        generation: generation, metered: details?.isConnectionExpensive)
    }
  }
  private let source: @Sendable () -> AsyncStream<NetInfo>
  public init(source: @escaping @Sendable () -> AsyncStream<NetInfo>) { self.source = source }
  public func changes() -> AsyncStream<NetworkStatus> {
    forwardHostEvents(source()) { $0.connection.status }
  }
  public var monitor: NetworkMonitor {
    NetworkMonitor(source: { forwardHostEvents(source()) { $0.connection } })
  }
}
public struct NetworkMonitor: Sendable {
  private let source: @Sendable () -> AsyncStream<NetworkConnection>
  public init(source: @escaping @Sendable () -> AsyncStream<NetworkConnection>) {
    self.source = source
  }
  public init(_ provider: any DeviceNetwork) {
    self.init(source: { forwardHostEvents(provider.changes()) { NetworkConnection($0) } })
  }
  public func updates() -> AsyncStream<NetworkConnection> { source() }
  public func changes() -> AsyncStream<NetworkConnection.Change> {
    let (stream, sink) = AsyncStream<NetworkConnection.Change>.makeStream()
    let task = Task {
      var previous: NetworkConnection?
      for await connection in source() {
        if let previous { sink.yield(.init(previous: previous, current: connection)) }
        previous = connection
      }
      sink.finish()
    }
    sink.onTermination = { _ in task.cancel() }
    return stream
  }
  public func status() async throws -> NetworkConnection {
    for await value in source() { return value }
    throw DeviceError.unavailable
  }
  public func waitForConnection(timeout: Duration = .seconds(30)) async -> Bool {
    await withTaskGroup(of: Bool.self) { group in
      group.addTask {
        for await value in source() where value.connected { return true }
        return false
      }
      group.addTask {
        try? await Task.sleep(for: timeout)
        return false
      }
      let result = await group.next() ?? false
      group.cancelAll()
      return result && !Task.isCancelled
    }
  }
  public func whenOnline<T: Sendable>(
    timeout: Duration = .seconds(30), _ run: @Sendable () async throws -> T
  ) async throws -> T {
    guard await waitForConnection(timeout: timeout) else {
      try Task.checkCancellation()
      throw DeviceError.unavailable
    }
    try Task.checkCancellation()
    return try await run()
  }
  public static func checkConnectivity(
    _ url: URL, timeout: TimeInterval = 5,
    transport: @Sendable (URLRequest) async throws -> Int = { request in
      let (_, response) = try await URLSession.shared.data(for: request)
      return (response as? HTTPURLResponse)?.statusCode ?? 0
    }
  ) async -> Bool {
    guard let scheme = url.scheme, ["https", "http"].contains(scheme), timeout > 0 else {
      return false
    }
    var request = URLRequest(
      url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
    request.httpMethod = "HEAD"
    do { return try await (200..<300).contains(transport(request)) } catch { return false }
  }
}
// MARK: - Sharing
public struct ShareContent: Sendable, Equatable {
  public struct File: Sendable, Equatable {
    public let path: String, mimeType: String, name: String
    public init(path: String, mimeType: String? = nil, name: String? = nil) {
      self.path = path
      let inferredName = name ?? (path as NSString).lastPathComponent
      self.name = inferredName
      self.mimeType = mimeType ?? Self.mimeType(for: inferredName)
    }
    public static func mimeType(for filename: String) -> String {
      let types = [
        "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "gif": "image/gif",
        "webp": "image/webp", "svg": "image/svg+xml", "pdf": "application/pdf",
        "doc": "application/msword",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls": "application/vnd.ms-excel",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "txt": "text/plain", "csv": "text/csv", "json": "application/json",
        "xml": "application/xml", "mp3": "audio/mpeg", "mp4": "video/mp4", "mov": "video/quicktime",
        "zip": "application/zip",
      ]
      return types[(filename as NSString).pathExtension.lowercased()] ?? "application/octet-stream"
    }
    public var url: URL {
      if let url = URL(string: path), url.isFileURL { return url }
      return URL(fileURLWithPath: path)
    }
  }
  public let title, text, dialogTitle: String?
  public let url: URL?
  public let files: [File]
  public init(
    title: String? = nil, text: String? = nil, url: URL? = nil, dialogTitle: String? = nil,
    files: [File] = []
  ) {
    self.title = title
    self.text = text
    self.url = url
    self.dialogTitle = dialogTitle
    self.files = files
  }
  public var hasContent: Bool {
    !(title ?? "").isEmpty || !(text ?? "").isEmpty || url != nil || !files.isEmpty
  }
  public enum Destination: Sendable { case twitter, facebook, linkedin, whatsapp, telegram, email }
  public func destination(_ destination: Destination) -> URL? {
    var endpoint: String
    var fields: [(String, String)]
    let text = text ?? title ?? ""
    switch destination {
    case .twitter:
      endpoint = "https://twitter.com/intent/tweet"
      fields = [("text", text)]
      if let url { fields.append(("url", url.absoluteString)) }
    case .facebook:
      guard let url else { return nil }
      endpoint = "https://www.facebook.com/sharer/sharer.php"
      fields = [("u", url.absoluteString)]
    case .linkedin:
      guard let url else { return nil }
      endpoint = "https://www.linkedin.com/sharing/share-offsite/"
      fields = [("url", url.absoluteString)]
    case .whatsapp:
      endpoint = "https://wa.me/"
      fields = [("text", text)]
    case .telegram:
      guard let url else { return nil }
      endpoint = "https://t.me/share/url"
      fields = [("url", url.absoluteString)]
      if !text.isEmpty { fields.append(("text", text)) }
    case .email:
      guard title?.rangeOfCharacter(from: .newlines) == nil else { return nil }
      endpoint = "mailto:"
      fields = [("subject", title ?? ""), ("body", self.text ?? url?.absoluteString ?? "")]
    }
    let allowed = CharacterSet(
      charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789*-._")
    let query = fields.map { key, value in
      key + "="
        + (value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "").replacingOccurrences(
          of: "%20", with: "+")
    }.joined(separator: "&")
    return URL(string: endpoint + "?" + query)
  }
}
public struct ShareResult: Sendable, Equatable {
  public let completed: Bool, activityType: String?, error: String?
  public init(completed: Bool, activityType: String? = nil, error: String? = nil) {
    self.completed = completed
    self.activityType = activityType
    self.error = error
  }
  public static let cancelled = Self(completed: false)
}
public struct SharingCapabilities: Sendable, Equatable {
  public let supported, fileSharing, multipleFiles: Bool
  public let mimeTypes: Set<String>?
  public init(
    supported: Bool, fileSharing: Bool, multipleFiles: Bool, mimeTypes: Set<String>? = nil
  ) {
    self.supported = supported
    self.fileSharing = fileSharing
    self.multipleFiles = multipleFiles
    self.mimeTypes = mimeTypes
  }
  public func accepts(_ value: ShareContent) -> Bool {
    guard supported, value.hasContent else { return false }
    guard !value.files.isEmpty else { return true }
    return fileSharing && (multipleFiles || value.files.count == 1)
      && value.files.allSatisfy { !$0.path.isEmpty && (mimeTypes?.contains($0.mimeType) ?? true) }
  }
}
@MainActor public protocol DeviceShare: Sendable {
  func capabilities() async -> SharingCapabilities
  func share(_ content: ShareContent) async -> ShareResult
}
extension DeviceShare {
  public func canShareContent(_ content: ShareContent) async -> Bool {
    await capabilities().accepts(content)
  }
  public func shareText(_ text: String, title: String? = nil) async -> ShareResult {
    await share(.init(title: title, text: text))
  }
  public func shareURL(_ url: URL, title: String? = nil) async -> ShareResult {
    await share(.init(title: title, url: url))
  }
  public func shareFiles(_ files: [ShareContent.File], content: ShareContent = .init()) async
    -> ShareResult
  {
    await share(
      .init(
        title: content.title, text: content.text, url: content.url,
        dialogTitle: content.dialogTitle, files: files))
  }
}
@MainActor public struct CapacitorShare: DeviceShare {
  public struct Payload: Sendable, Equatable, Encodable {
    public let title, text, url, dialogTitle: String?
    public let files: [String]?
    public init(_ value: ShareContent) {
      title = value.title
      text = value.text
      url = value.url?.absoluteString
      dialogTitle = value.dialogTitle
      files = value.files.isEmpty ? nil : value.files.map(\.path)
    }
  }
  public struct Plugin {
    public let canShare: @MainActor () async -> Bool
    public let send: @MainActor (Payload) async throws -> String?
    public init(
      canShare: @escaping @MainActor () async -> Bool,
      send: @escaping @MainActor (Payload) async throws -> String?
    ) {
      self.canShare = canShare
      self.send = send
    }
  }
  private let plugin: Plugin?
  private let navigator: (@MainActor (Payload) async throws -> Void)?
  public init(plugin: Plugin? = nil, navigator: (@MainActor (Payload) async throws -> Void)? = nil)
  {
    self.plugin = plugin
    self.navigator = navigator
  }
  public func capabilities() async -> SharingCapabilities {
    if let plugin {
      let supported = await plugin.canShare()
      return .init(supported: supported, fileSharing: supported, multipleFiles: supported)
    }
    return .init(supported: navigator != nil, fileSharing: false, multipleFiles: false)
  }
  public func share(_ content: ShareContent) async -> ShareResult {
    guard await canShareContent(content) else {
      return .init(
        completed: false,
        error: t("share.unsupported", defaultValue: "Sharing this content is unavailable."))
    }
    do {
      if let plugin {
        return .init(completed: true, activityType: try await plugin.send(Payload(content)))
      }
      guard let navigator else { throw DeviceError.unavailable }
      try await navigator(
        Payload(.init(title: content.title, text: content.text, url: content.url)))
      return .init(completed: true)
    } catch {
      if error is CancellationError || (error as NSError).domain == "AbortError"
        || error.localizedDescription.localizedCaseInsensitiveContains("cancel")
      {
        return .cancelled
      }
      return .init(completed: false, error: error.localizedDescription)
    }
  }
}
#if os(iOS)
  @MainActor public final class AppleActivityShare: DeviceShare {
    private weak var presenter: UIViewController?
    public init(presenter: UIViewController) { self.presenter = presenter }
    public func capabilities() async -> SharingCapabilities {
      let ready =
        presenter?.viewIfLoaded?.window != nil && presenter?.presentedViewController == nil
      return .init(supported: ready, fileSharing: ready, multipleFiles: ready)
    }
    public func share(_ content: ShareContent) async -> ShareResult {
      guard await canShareContent(content), let presenter else {
        return .init(
          completed: false,
          error: t("share.unsupported", defaultValue: "Sharing this content is unavailable."))
      }
      var items = [Any]()
      if let text = content.text ?? content.title, !text.isEmpty { items.append(text) }
      if let url = content.url { items.append(url) }
      for file in content.files {
        let url = file.url
        guard FileManager.default.isReadableFile(atPath: url.path) else {
          return .init(
            completed: false,
            error: t("share.fileUnavailable", defaultValue: "A selected file is unavailable."))
        }
        items.append(url)
      }
      guard !items.isEmpty else { return .init(completed: false) }
      let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
      sheet.title = content.dialogTitle ?? content.title
      if let popover = sheet.popoverPresentationController {
        popover.sourceView = presenter.view
        popover.sourceRect = CGRect(
          x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
        popover.permittedArrowDirections = []
      }
      return await withCheckedContinuation { continuation in
        sheet.completionWithItemsHandler = { activity, completed, _, error in
          continuation.resume(
            returning: .init(
              completed: completed, activityType: activity?.rawValue,
              error: error?.localizedDescription))
        }
        presenter.present(sheet, animated: true)
      }
    }
  }
#endif
#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeDeviceShare: View {
    private let content: ShareContent
    public init(_ content: ShareContent) { self.content = content }
    public var body: some View {
      let urls = content.files.map(\.url) + [content.url].compactMap { $0 }
      let text = content.text ?? content.title ?? ""
      let title = Text(content.title ?? "")
      let label = content.dialogTitle ?? t("share.action", defaultValue: "Share")
      if urls.isEmpty {
        ShareLink(item: text, subject: title) { Text(label) }.disabled(text.isEmpty)
      } else {
        ShareLink(
          items: urls, subject: title, message: Text(text),
          preview: { SharePreview($0.lastPathComponent) }, label: { Text(label) }
        )
      }
    }
  }
  public struct MoleculeBiometricButton: View {
    private let provider: any DeviceAuthentication
    private let prompt: BiometricPrompt
    private let completion: (BiometricPrompt.Outcome) -> Void
    @State private var waiting = false
    public init(
      _ prompt: BiometricPrompt, provider: any DeviceAuthentication = AppleAuthentication(),
      completion: @escaping (BiometricPrompt.Outcome) -> Void
    ) {
      self.provider = provider
      self.prompt = prompt
      self.completion = completion
    }
    public var body: some View {
      MoleculeButton(
        BiometricPrompt.availability(provider).description, id: "biometric-authenticate"
      ) {
        waiting = true
        Task {
          let outcome = await prompt.authenticate(using: provider)
          waiting = false
          completion(outcome)
        }
      }.disabled(waiting).accessibilityHint(Text(prompt.reason))
    }
  }
  public struct MoleculeNetworkStatus: View {
    private let monitor: NetworkMonitor
    @State private var connection: NetworkConnection?
    public init(_ monitor: NetworkMonitor = NetworkMonitor(AppleNetwork())) {
      self.monitor = monitor
    }
    public var body: some View {
      Label(
        connection?.type.label ?? NetworkConnection.Kind.unknown.label,
        systemImage: connection?.connected == true ? "network" : "network.slash"
      )
      .accessibilityLabel(Text(connection?.type.label ?? NetworkConnection.Kind.unknown.label))
      .task { for await value in monitor.updates() { connection = value } }
    }
  }
#endif

extension CapacitorBadge {
  public var capabilities: BadgeCapabilities {
    get async {
      let supported: Bool
      if let plugin {
        supported = await plugin.isSupported()
      } else {
        supported = await fallback?.permission() ?? .unsupported != .unsupported
      }
      return .init(
        supported: supported, requiresPermission: plugin != nil, supportsText: false,
        canClear: supported, maxCount: maximum)
    }
  }
}

extension ReactNativeClipboard {
  public struct Capabilities: Sendable, Equatable {
    public let supported, canRead, canWrite, canReadImage, canWriteImage, canReadHTML: Bool
  }
  public var capabilities: Capabilities {
    .init(
      supported: true, canRead: true, canWrite: true, canReadImage: supportsImages,
      canWriteImage: supportsImages, canReadHTML: false)
  }
  public func read() -> ClipboardPayload { .init(text: readText() ?? "") }
  public var hasContent: Bool { !(readText() ?? "").isEmpty }
}

extension ReactNativeNetwork {
  public struct Capabilities: Sendable, Equatable {
    public let supported, canDetectConnectionType, canDetectCellularGeneration, canEstimateSpeed,
      canDetectMetered: Bool
  }
  public var capabilities: Capabilities {
    .init(
      supported: true, canDetectConnectionType: true, canDetectCellularGeneration: true,
      canEstimateSpeed: false, canDetectMetered: true)
  }
  /// Share a native NetInfo listener while at least one consumer needs updates.
  public func shared() -> ReactNativeNetwork {
    let source = NetInfoStream(source)
    return ReactNativeNetwork { source.subscribe() }
  }
  private actor NetInfoStream {
    private let source: @Sendable () -> AsyncStream<NetInfo>
    private var subscribers: [UUID: AsyncStream<NetInfo>.Continuation] = [:]
    private var active: Task<Void, Never>?
    private var latest: NetInfo?
    private var generation = UUID()
    init(_ source: @escaping @Sendable () -> AsyncStream<NetInfo>) { self.source = source }
    deinit { active?.cancel() }
    nonisolated func subscribe() -> AsyncStream<NetInfo> {
      let id = UUID()
      let (stream, sink) = AsyncStream<NetInfo>.makeStream()
      let registration = Task { await add(id, sink) }
      sink.onTermination = { _ in
        Task {
          await registration.value
          await self.remove(id)
        }
      }
      return stream
    }
    private func add(_ id: UUID, _ sink: AsyncStream<NetInfo>.Continuation) {
      subscribers[id] = sink
      if let latest { sink.yield(latest) }
      guard active == nil else { return }
      let ticket = generation
      let updates = source()
      active = Task { [weak self] in
        for await update in updates {
          guard !Task.isCancelled else { return }
          await self?.receive(update, ticket)
        }
        await self?.finish(ticket)
      }
    }
    private func receive(_ value: NetInfo, _ ticket: UUID) {
      guard ticket == generation else { return }
      latest = value
      for subscriber in subscribers.values { subscriber.yield(value) }
    }
    private func remove(_ id: UUID) {
      subscribers[id] = nil
      if subscribers.isEmpty { finish(generation) }
    }
    private func finish(_ ticket: UUID) {
      guard ticket == generation else { return }
      generation = UUID()
      active?.cancel()
      active = nil
      latest = nil
      let listeners = subscribers.values
      subscribers.removeAll()
      for sink in listeners { sink.finish() }
    }
  }
}
