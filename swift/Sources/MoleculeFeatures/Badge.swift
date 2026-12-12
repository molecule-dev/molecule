import Foundation
import MoleculeCore

public enum BadgeError: Error { case invalidInterval }
public enum BadgePermission: Sendable { case prompt, granted, denied, unsupported }
public struct BadgeState: Sendable, Equatable {
  public let count: Int
  public let permission: BadgePermission
  public var supported: Bool { permission != .unsupported }
  public var permissionGranted: Bool { permission == .granted }
}

public protocol BadgeProvider: Sendable {
  var maximum: Int? { get }
  func permission() async -> BadgePermission
  func requestPermission() async throws -> BadgePermission
  func display(_ count: Int) async throws
}

extension DeviceBonds {
  public static let badge = Bond<any BadgeProvider>("badge")
}

/// Badge updates are serialized across suspensions. Commit state only after the device acknowledges a write.
public actor AppBadge {
  private let provider: any BadgeProvider
  private var updating = false
  private var pending: [CheckedContinuation<Void, Never>] = []
  public private(set) var count: Int
  public init(provider: any BadgeProvider, initial: Int = 0) {
    self.provider = provider
    count = max(0, min(initial, provider.maximum ?? .max))
  }
  public func state() async -> BadgeState {
    let permission = await provider.permission()
    return .init(count: count, permission: permission)
  }
  private func acquire() async {
    if updating { await withCheckedContinuation { pending.append($0) } } else { updating = true }
  }
  private func release() {
    if pending.isEmpty { updating = false } else { pending.removeFirst().resume() }
  }
  private func update(prompt: Bool, transform: @Sendable (Int) -> Int) async throws -> Int {
    await acquire()
    defer { release() }
    try Task.checkCancellation()
    var permission = await provider.permission()
    if prompt && permission == .prompt { permission = try await provider.requestPermission() }
    guard permission != .unsupported else { throw DeviceError.unavailable }
    guard permission == .granted else { throw DeviceError.denied }
    let next = max(0, min(transform(count), provider.maximum ?? .max))
    try Task.checkCancellation()
    try await provider.display(next)
    count = next
    return count
  }
  public func set(_ value: Int, requestPermission: Bool = false) async throws {
    _ = try await update(prompt: requestPermission) { _ in value }
  }
  public func clear() async throws { try await set(0) }
  @discardableResult public func increment(_ amount: Int = 1) async throws -> Int {
    try await update(prompt: false) { current in
      let (sum, overflow) = current.addingReportingOverflow(max(0, amount))
      return overflow ? .max : sum
    }
  }
  @discardableResult public func decrement(_ amount: Int = 1) async throws -> Int {
    try await update(prompt: false) { $0 - max(0, amount) }
  }
  /// Run in a caller-owned task. Cancellation stops polling and propagates to the caller.
  public func sync(every interval: Duration = .seconds(5), read: @Sendable () async throws -> Int)
    async throws
  {
    guard interval > .zero else { throw BadgeError.invalidInterval }
    while !Task.isCancelled {
      try await set(read())
      try await Task.sleep(for: interval)
    }
    try Task.checkCancellation()
  }
}

#if canImport(UserNotifications)
  import UserNotifications

  public struct AppleBadge: BadgeProvider {
    public let maximum: Int? = nil
    public init() {}
    public func permission() async -> BadgePermission {
      let settings = await UNUserNotificationCenter.current().notificationSettings()
      if settings.authorizationStatus == .notDetermined { return .prompt }
      switch settings.badgeSetting {
      case .enabled: return .granted
      case .notSupported: return .unsupported
      default: return .denied
      }
    }
    public func requestPermission() async throws -> BadgePermission {
      _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.badge])
      return await permission()
    }
    public func display(_ count: Int) async throws {
      try await UNUserNotificationCenter.current().setBadgeCount(count)
    }
  }
#endif

/// App-private clipboard for contexts where accessing the system pasteboard is undesirable.
@MainActor public final class MemoryClipboard: DeviceClipboard {
  private var text: String?
  private var html: String?
  public init() {}
  public func write(text: String, html: String? = nil) {
    self.text = text
    self.html = html
  }
  public func readText() -> String? { text }
  public func readHTML() -> String? { html }
  public func clear() {
    text = nil
    html = nil
  }
}
