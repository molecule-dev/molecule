import Foundation
import MoleculeCore
import Observation

/// Owns the startup tasks of a single mounted app. Push and deep-link failures
/// are nonfatal. A device readiness failure can be retried by the host.
@MainActor @Observable public final class FrameworkPlatform {
  public struct Options {
    public var deviceReady: @MainActor () async throws -> Void = {}
    public var registerPush: (@MainActor () async throws -> Void)?
    public var subscribe:
      (@MainActor (@escaping @MainActor (URL) -> Void) throws -> @MainActor () -> Void)?
    public var launch: (@MainActor () async throws -> URL?)?
    public var onLink: (@MainActor (URL) -> Void)?
    public var onReady: (@MainActor () async -> Void)?
    public var warn: (@MainActor (String, any Error) async -> Void)?
    public init() {}
  }
  public private(set) var ready = false
  public private(set) var deviceReady = false
  public private(set) var pushReady = false
  public private(set) var error: (any Error)?
  private let options: Options
  private var active = true
  private var task: Task<Void, Error>?
  private var unsubscribe: (@MainActor () -> Void)?
  init(_ options: Options) { self.options = options }
  private func push() async {
    do { try await options.registerPush?() } catch {
      if active { await options.warn?("Push notification initialization failed:", error) }
    }
    if active { pushReady = true }
  }
  private func links() async {
    guard active, let onLink = options.onLink else { return }
    unsubscribe?()
    unsubscribe = nil
    do {
      unsubscribe = try options.subscribe? { [weak self] url in
        if self?.active == true { onLink(url) }
      }
      if let url = try await options.launch?(), active { onLink(url) }
    } catch {
      if active { await options.warn?("Deep link initialization failed:", error) }
    }
  }
  private func start() async throws {
    defer { task = nil }
    error = nil
    do { try await options.deviceReady() } catch {
      if active { self.error = error }
      throw error
    }
    guard active else { return }
    deviceReady = true
    async let registration: Void = push()
    await links()
    await registration
    guard active, !ready else { return }
    ready = true
    await options.onReady?()
  }
  @discardableResult func schedule() -> Task<Void, Error> {
    if let task { return task }
    let next = Task { @MainActor in
      guard active else { throw CancellationError() }
      try await start()
    }
    task = next
    return next
  }
  public func settle() async { _ = await task?.result }
  public func initialize() async throws { try await schedule().value }
  func destroy() {
    active = false
    task?.cancel()
    task = nil
    unsubscribe?()
    unsubscribe = nil
  }
}
extension FrameworkHooks {
  public func useCapacitorApp(_ options: FrameworkPlatform.Options) async throws
    -> FrameworkPlatform
  {
    let coordinator = FrameworkPlatform(options)
    try await own { coordinator.destroy() }
    coordinator.schedule()
    return coordinator
  }
  public func useCapacitorApp(
    pushNotifications: Bool = false, onDeepLink: (@MainActor (URL) -> Void)? = nil,
    onReady: (@MainActor () async -> Void)? = nil
  ) async throws -> FrameworkPlatform {
    var options = FrameworkPlatform.Options()
    let context = context
    options.onReady = onReady
    if pushNotifications {
      options.registerPush = {
        let push = try await context.require(DeviceBonds.push)
        _ = try await push.register(vapidPublicKey: nil)
      }
    }
    if let onDeepLink {
      options.onLink = onDeepLink
      if let provider = try? await context.require(DeviceBonds.lifecycle) {
        options.subscribe = { receive in
          provider.observe { if case .open(let url) = $0 { receive(url) } }
        }
        options.launch = { provider.launch?.url }
      } else {
        options.launch = { throw BondRegistry.Failure.missing("lifecycle", nil) }
      }
    }
    options.warn = { message, error in
      let logger = try? await context.require(AppLogger.bond)
      await logger?.log(.warn, message, context: ["reason": error.localizedDescription])
    }
    return try await useCapacitorApp(options)
  }
}
