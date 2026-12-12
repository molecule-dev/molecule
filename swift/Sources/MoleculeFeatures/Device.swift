import Foundation
import MoleculeCore

public enum DeviceError: Error { case unavailable, denied, missing, invalidEvent }

public enum BiometricKind: Sendable { case face, fingerprint, iris, unavailable }

@MainActor public protocol DeviceAuthentication: Sendable {
  var biometric: BiometricKind { get }
  var isSecure: Bool { get }
  func authenticate(reason: String, allowPasscode: Bool) async throws -> Bool
}

@MainActor public protocol DeviceClipboard: Sendable {
  func write(text: String, html: String?) throws
  func readText() -> String?
  func readHTML() -> String?
  func clear()
}

public struct NetworkStatus: Sendable, Equatable {
  public enum Link: Sendable { case wifi, wired, cellular, other, offline }
  public let link: Link
  public let expensive: Bool
  public let constrained: Bool
  public var connected: Bool { link != .offline }
  public init(link: Link, expensive: Bool = false, constrained: Bool = false) {
    self.link = link
    self.expensive = expensive
    self.constrained = constrained
  }
}

public protocol DeviceNetwork: Sendable {
  func changes() -> AsyncStream<NetworkStatus>
}

@MainActor public protocol DeviceCalendar: Sendable {
  func requestPermission() async throws -> Bool
  func events(in interval: DateInterval) -> [Schedule.Event]
  func create(_ event: Schedule.Event) throws -> String
  func update(_ event: Schedule.Event) throws
  func remove(id: String) throws
}

public enum DeviceBonds {
  public static let authentication = Bond<any DeviceAuthentication>("biometrics")
  public static let clipboard = Bond<any DeviceClipboard>("clipboard")
  public static let calendar = Bond<any DeviceCalendar>("device-calendar")
  public static let network = Bond<any DeviceNetwork>("network")
}

/// Load calendar events after an explicit user gesture. Preserve the existing schedule on refusal.
extension Schedule {
  @MainActor public mutating func importEvents(from provider: any DeviceCalendar) async throws {
    guard try await provider.requestPermission() else { throw DeviceError.denied }
    guard let interval = calendar.dateInterval(of: component, for: date) else {
      throw DeviceError.invalidEvent
    }
    try setEvents(provider.events(in: interval))
  }
}

#if canImport(LocalAuthentication)
  import LocalAuthentication

  @MainActor public struct AppleAuthentication: DeviceAuthentication {
    public init() {}
    public var biometric: BiometricKind {
      let context = LAContext()
      guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else {
        return .unavailable
      }
      switch context.biometryType {
      case .faceID: return .face
      case .touchID: return .fingerprint
      #if os(visionOS)
        case .opticID: return .iris
      #endif
      default: return .unavailable
      }
    }
    public var isSecure: Bool {
      LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
    }
    public func authenticate(reason: String, allowPasscode: Bool) async throws -> Bool {
      guard !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw DeviceError.unavailable
      }
      let context = LAContext()
      let policy: LAPolicy =
        allowPasscode ? .deviceOwnerAuthentication : .deviceOwnerAuthenticationWithBiometrics
      return try await withCheckedThrowingContinuation { continuation in
        context.evaluatePolicy(policy, localizedReason: reason) { success, error in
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

#if canImport(Network)
  import Network

  public struct AppleNetwork: DeviceNetwork {
    public init() {}
    public func changes() -> AsyncStream<NetworkStatus> {
      AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { path in
          let link: NetworkStatus.Link
          if path.status != .satisfied {
            link = .offline
          } else if path.usesInterfaceType(.wifi) {
            link = .wifi
          } else if path.usesInterfaceType(.wiredEthernet) {
            link = .wired
          } else if path.usesInterfaceType(.cellular) {
            link = .cellular
          } else {
            link = .other
          }
          continuation.yield(
            .init(link: link, expensive: path.isExpensive, constrained: path.isConstrained))
        }
        continuation.onTermination = { _ in monitor.cancel() }
        monitor.start(queue: DispatchQueue(label: "dev.molecule.network"))
      }
    }
  }
#endif

#if canImport(UIKit)
  import UIKit
  import UniformTypeIdentifiers

  @MainActor public struct AppleClipboard: DeviceClipboard {
    public init() {}
    public func write(text: String, html: String?) throws {
      var item: [String: Any] = [UTType.plainText.identifier: text]
      if let html { item[UTType.html.identifier] = Data(html.utf8) }
      UIPasteboard.general.setItems([item])
    }
    public func readText() -> String? { UIPasteboard.general.string }
    public func readHTML() -> String? {
      UIPasteboard.general.data(forPasteboardType: UTType.html.identifier).map {
        String(decoding: $0, as: UTF8.self)
      }
    }
    public func clear() { UIPasteboard.general.items = [] }
  }
#elseif canImport(AppKit)
  import AppKit

  @MainActor public struct AppleClipboard: DeviceClipboard {
    private let board: NSPasteboard
    public init(board: NSPasteboard = .general) { self.board = board }
    public func write(text: String, html: String?) throws {
      clear()
      guard board.setString(text, forType: .string) else { throw DeviceError.unavailable }
      if let html, !board.setString(html, forType: .html) { throw DeviceError.unavailable }
    }
    public func readText() -> String? { board.string(forType: .string) }
    public func readHTML() -> String? { board.string(forType: .html) }
    public func clear() { board.clearContents() }
  }
#endif

#if canImport(EventKit)
  import EventKit

  @MainActor public final class AppleCalendar: DeviceCalendar {
    private let store = EKEventStore()
    public init() {}
    public func requestPermission() async throws -> Bool {
      try await withCheckedThrowingContinuation { continuation in
        store.requestFullAccessToEvents { granted, error in
          if let error {
            continuation.resume(throwing: error)
          } else {
            continuation.resume(returning: granted)
          }
        }
      }
    }
    public func events(in interval: DateInterval) -> [Schedule.Event] {
      let predicate = store.predicateForEvents(
        withStart: interval.start, end: interval.end, calendars: nil)
      return store.events(matching: predicate).compactMap { event in
        guard let id = event.eventIdentifier, let start = event.startDate, let end = event.endDate
        else { return nil }
        return Schedule.Event(
          id: id, title: event.title ?? "", start: start, end: end, allDay: event.isAllDay)
      }
    }
    private func save(_ value: Schedule.Event, to event: EKEvent) throws {
      guard value.end > value.start else { throw DeviceError.invalidEvent }
      event.title = value.title
      event.startDate = value.start
      event.endDate = value.end
      event.isAllDay = value.allDay
      try store.save(event, span: .thisEvent)
    }
    public func create(_ event: Schedule.Event) throws -> String {
      guard let calendar = store.defaultCalendarForNewEvents else { throw DeviceError.unavailable }
      let newEvent = EKEvent(eventStore: store)
      newEvent.calendar = calendar
      try save(event, to: newEvent)
      guard let id = newEvent.eventIdentifier else { throw DeviceError.missing }
      return id
    }
    public func update(_ event: Schedule.Event) throws {
      guard let existing = store.event(withIdentifier: event.id) else { throw DeviceError.missing }
      try save(event, to: existing)
    }
    public func remove(id: String) throws {
      guard let event = store.event(withIdentifier: id) else { throw DeviceError.missing }
      try store.remove(event, span: .thisEvent)
    }
  }
#endif
