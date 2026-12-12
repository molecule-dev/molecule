import Foundation
import MoleculeCore

public struct BadgeCapabilities: Sendable, Equatable {
  public let supported, requiresPermission, supportsText, canClear: Bool
  public let maxCount: Int?
}

public struct BadgeController: Sendable {
  private let provider: any BadgeProvider
  private let badge: AppBadge
  public init(_ provider: any BadgeProvider, initial: Int = 0) {
    self.provider = provider
    badge = AppBadge(provider: provider, initial: initial)
  }
  public static func isSupported(in registry: BondRegistry) async -> Bool {
    guard let provider = await registry.getProvider(DeviceBonds.badge) else { return false }
    return await provider.permission() != .unsupported
  }
  public var capabilities: BadgeCapabilities {
    get async {
      let supported = await provider.permission() != .unsupported
      return .init(
        supported: supported, requiresPermission: supported, supportsText: false,
        canClear: supported, maxCount: provider.maximum)
    }
  }
  public var state: BadgeState { get async { await badge.state() } }
  public var count: Int { get async { await badge.count } }
  public func permission() async -> BadgePermission { await provider.permission() }
  public func requestPermission() async throws -> BadgePermission {
    try await provider.requestPermission()
  }
  public func set(_ count: Int) async throws { try await badge.set(count) }
  public func clear() async throws { try await badge.clear() }
  @discardableResult public func increment(_ amount: Int = 1) async throws -> Int {
    try await badge.increment(amount)
  }
  @discardableResult public func decrement(_ amount: Int = 1) async throws -> Int {
    try await badge.decrement(amount)
  }
  @discardableResult public func setWithPermission(_ count: Int) async -> Bool {
    do {
      try await badge.set(count, requestPermission: true)
      return true
    } catch { return false }
  }
  /// Cancelling the returned task stops synchronization. A transient failure skips one poll.
  public func sync(
    every interval: Duration = .seconds(5), read: @escaping @Sendable () async throws -> Int
  ) throws -> Task<Void, Never> {
    guard interval > .zero else { throw BadgeError.invalidInterval }
    return Task {
      while !Task.isCancelled {
        do { try await badge.set(read()) } catch is CancellationError { return } catch {
          if Task.isCancelled { return }
        }
        do { try await Task.sleep(for: interval) } catch { return }
      }
    }
  }
}

public struct BrightnessOptions: Sendable {
  public var persist, animate: Bool
  public var animationDuration: Double
  public init(persist: Bool = false, animate: Bool = false, animationDuration: Double = 300) {
    self.persist = persist
    self.animate = animate
    self.animationDuration = animationDuration
  }
}

/// Explicit restoration avoids changing the user's screen merely by constructing a service.
@MainActor public final class BrightnessController {
  public struct Capabilities: Sendable {
    public let supported = true
    public let canControlAuto, canKeepScreenOn, canReadSystemBrightness: Bool
    public let minBrightness = 0.0, maxBrightness = 1.0
  }
  private let provider: any DeviceBrightness
  private let defaults: UserDefaults
  private let key: String
  private var animation: Task<Void, Error>?
  private var generation = 0
  public init(
    _ provider: any DeviceBrightness, defaults: UserDefaults = .standard,
    key: String = "molecule.brightness"
  ) {
    self.provider = provider
    self.defaults = defaults
    self.key = key
  }
  public var capabilities: Capabilities {
    .init(
      canControlAuto: provider.canControlAuto, canKeepScreenOn: true,
      canReadSystemBrightness: provider.canReadSystemBrightness)
  }
  public var state: BrightnessState { provider.state }
  public var isAnimating: Bool { animation != nil }
  public func stop() {
    generation += 1
    animation?.cancel()
    animation = nil
  }
  public func reset() {
    stop()
    defaults.removeObject(forKey: key)
    provider.reset()
  }
  public func restore() {
    guard let value = defaults.object(forKey: key) as? Double else { return }
    stop()
    provider.set(BrightnessState.clamp(value))
  }
  public func keepScreenOn(_ value: Bool) { provider.keepScreenOn(value) }
  public func automatic(_ value: Bool) throws { try provider.automatic(value) }
  public func set(_ target: Double, options: BrightnessOptions = .init()) async throws {
    try Task.checkCancellation()
    stop()
    let current = generation
    let level = BrightnessState.clamp(target)
    if options.animate && options.animationDuration.isFinite && options.animationDuration > 0 {
      let animation = Task { [provider] in
        try await provider.animate(to: level, seconds: options.animationDuration / 1000)
      }
      self.animation = animation
      defer { if current == generation { self.animation = nil } }
      try await withTaskCancellationHandler(
        operation: { try await animation.value }, onCancel: { animation.cancel() })
    } else {
      provider.set(level)
    }
    guard generation == current else { throw CancellationError() }
    if options.persist { defaults.set(provider.state.value, forKey: key) }
  }
  public func increase(_ amount: Double = 0.1) async throws { try await set(state.value + amount) }
  public func decrease(_ amount: Double = 0.1) async throws { try await set(state.value - amount) }
  public func setMin() async throws { try await set(0) }
  public func setMax() async throws { try await set(1) }
  public func setHalf() async throws { try await set(0.5) }
}

@MainActor public final class BiometricService {
  private let provider: any DeviceAuthentication
  public init(_ provider: any DeviceAuthentication) { self.provider = provider }
  public static func resolve(in registry: BondRegistry) async throws -> BiometricService {
    if let provider = await registry.getProvider(DeviceBonds.authentication) {
      return .init(provider)
    }
    #if canImport(LocalAuthentication)
      let native = AppleAuthentication()
      do { try await registry.register(DeviceBonds.authentication, native) } catch BondRegistry
        .Failure.duplicate
      {}
    #endif
    return try await .init(registry.require(DeviceBonds.authentication))
  }
  public var availability: BiometricPrompt.Availability { BiometricPrompt.availability(provider) }
  public var biometric: BiometricKind { provider.biometric }
  public var isDeviceSecure: Bool { provider.isSecure }

  /// A negative match can be retried. Cancellation, lockout and all provider errors are terminal.
  public func authenticate(
    _ prompt: BiometricPrompt, title: String? = nil, subtitle: String? = nil, maxAttempts: Int = 1
  ) async -> BiometricPrompt.Outcome {
    guard maxAttempts > 0, !prompt.reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else {
      return .init(
        errorCode: .unknown,
        errorMessage: t(
          "biometrics.reason", defaultValue: "A reason and a positive attempt limit are required."))
    }
    let reason = [title, subtitle, prompt.reason].compactMap {
      $0?.trimmingCharacters(in: .whitespacesAndNewlines)
    }.filter { !$0.isEmpty }.joined(separator: "\n")
    let challenge = BiometricPrompt(
      reason: reason, allowDeviceCredential: prompt.allowDeviceCredential,
      cancelTitle: prompt.cancelTitle, fallbackTitle: prompt.fallbackTitle)
    for _ in 0..<maxAttempts {
      guard !Task.isCancelled else { return .init(errorCode: .systemCancel) }
      let outcome = await challenge.authenticate(using: provider)
      guard !Task.isCancelled else { return .init(errorCode: .systemCancel) }
      if outcome.errorCode != .unknown || outcome.errorMessage != nil { return outcome }
    }
    return .init(errorCode: .unknown)
  }
}

public struct ClipboardContent: Equatable, Sendable {
  public var formats: [String: Data]
  public init(_ payload: ClipboardPayload = .init(), url: URL? = nil, custom: [String: Data] = [:])
  {
    formats = custom
    if let text = payload.text { formats["text/plain"] = Data(text.utf8) }
    if let html = payload.html { formats["text/html"] = Data(html.utf8) }
    if let image = payload.image { formats[image.mimeType] = image.data }
    if let url { formats["text/uri-list"] = Data(url.absoluteString.utf8) }
  }
  private func string(_ type: String) -> String? {
    formats[type].flatMap { String(data: $0, encoding: .utf8) }
  }
  public var types: [String] { formats.keys.sorted() }
  public var text: String? { string("text/plain") }
  public var html: String? { string("text/html") }
  public var url: URL? { string("text/uri-list").flatMap { URL(string: $0) } }
  public var image: ClipboardPayload.Image? {
    guard let mime = types.first(where: { $0.hasPrefix("image/") }), let bytes = formats[mime]
    else { return nil }
    return try? .init(mimeType: mime, data: bytes)
  }
  public func selecting(_ preferred: Set<String>?) -> Self {
    guard let preferred else { return self }
    return .init(custom: formats.filter { preferred.contains($0.key) })
  }
}

@MainActor public protocol ClipboardStore: Sendable {
  var revision: Int { get }
  var types: [String] { get }
  func read(_ preferred: Set<String>?) -> ClipboardContent
  func write(_ content: ClipboardContent) throws
  func clear()
}

@MainActor public final class PrivateClipboardStore: ClipboardStore {
  public private(set) var revision = 0
  private var item = ClipboardContent()
  public init() {}
  public var types: [String] { item.types }
  public func read(_ preferred: Set<String>?) -> ClipboardContent { item.selecting(preferred) }
  public func write(_ content: ClipboardContent) {
    item = content
    revision += 1
  }
  public func clear() { write(.init()) }
}

@MainActor public final class ClipboardService: RichPasteboard {
  public struct Change: Sendable, Equatable {
    public let types: [String]
    public var hasContent: Bool { !types.isEmpty }
  }
  public struct Capabilities: Sendable {
    public let supported = true, canRead = true, canWrite = true
    public let canReadImage = true, canWriteImage = true, canReadHTML = true
    public let availableTypes: [String]
  }
  private let store: any ClipboardStore
  private var revision: Int
  private var listeners: [UUID: (Change) -> Void] = [:]
  private var polling: Task<Void, Never>?
  public var confirmation: (String) -> Void = { _ in }
  public init(_ store: any ClipboardStore) {
    self.store = store
    revision = store.revision
  }
  public var types: [String] { store.types }
  public var hasContent: Bool { !types.isEmpty }
  public var capabilities: Capabilities { .init(availableTypes: types) }
  public func read(preferred: Set<String>? = nil) -> ClipboardContent { store.read(preferred) }
  public func readText() -> String? { read(preferred: ["text/plain"]).text }
  public func readHTML() -> String? { read(preferred: ["text/html"]).html }
  public func readImage() -> ClipboardPayload.Image? {
    read(preferred: Set(types.filter { $0.hasPrefix("image/") })).image
  }
  public func write(
    _ content: ClipboardContent, label: String? = nil, showConfirmation: Bool = false
  ) throws {
    guard !content.formats.isEmpty,
      content.types.allSatisfy({ $0.contains("/") && !$0.contains(where: \.isWhitespace) })
    else { throw DeviceError.invalidEvent }
    try store.write(content)
    poll()
    if showConfirmation { confirmation(label ?? t("clipboard.copied", defaultValue: "Copied")) }
  }
  public func write(text: String, html: String? = nil) throws {
    try writeItem(.init(text: text, html: html))
  }
  public func writeHTML(_ html: String, fallback: String? = nil) throws {
    try writeItem(.init(text: fallback, html: html))
  }
  public func writeImage(_ image: ClipboardPayload.Image) throws {
    try writeItem(.init(image: image))
  }
  public func writeItem(_ item: ClipboardPayload) throws { try write(.init(item)) }
  public func clear() {
    store.clear()
    poll()
  }
  public func contains(_ text: String) -> Bool { readText() == text }
  public func copy(_ text: String, fallback: (String) -> Bool) -> Bool {
    do {
      try write(text: text)
      return true
    } catch { return fallback(text) }
  }
  public func poll() {
    guard revision != store.revision else { return }
    revision = store.revision
    let change = Change(types: types)
    for callback in listeners.values { callback(change) }
  }
  /// Revision polling never reads the pasteboard contents.
  public func onChange(_ callback: @escaping (Change) -> Void) -> @MainActor () -> Void {
    let id = UUID()
    listeners[id] = callback
    if polling == nil {
      polling = Task { [weak self] in
        while !Task.isCancelled {
          do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
          guard let self else { return }
          self.poll()
        }
      }
    }
    return { [weak self] in
      self?.listeners[id] = nil
      if self?.listeners.isEmpty == true {
        self?.polling?.cancel()
        self?.polling = nil
      }
    }
  }
}

#if os(iOS) || os(macOS)
  import UniformTypeIdentifiers
  #if os(iOS)
    import UIKit
  #else
    import AppKit
  #endif

  @MainActor public final class SystemClipboardStore: ClipboardStore {
    #if os(iOS)
      private let board: UIPasteboard
      public init(_ board: UIPasteboard = .general) { self.board = board }
      private var identifiers: [String] { board.types }
    #else
      private let board: NSPasteboard
      public init(_ board: NSPasteboard = .general) { self.board = board }
      private var identifiers: [String] { board.types?.map(\.rawValue) ?? [] }
    #endif
    public var revision: Int { board.changeCount }
    private func mime(_ id: String) -> String? {
      if id == UTType.url.identifier { return "text/uri-list" }
      if id == UTType.utf8PlainText.identifier || id == UTType.plainText.identifier {
        return "text/plain"
      }
      return UTType(id)?.preferredMIMEType
    }
    private func identifier(_ type: String) throws -> String {
      if type == "text/uri-list" { return UTType.url.identifier }
      if type == "text/plain" { return UTType.utf8PlainText.identifier }
      guard let id = UTType(mimeType: type)?.identifier else { throw DeviceError.unavailable }
      return id
    }
    public var types: [String] { Set(identifiers.compactMap { mime($0) }).sorted() }
    public func read(_ preferred: Set<String>?) -> ClipboardContent {
      var content = ClipboardContent()
      for id in identifiers {
        guard let type = mime(id), preferred?.contains(type) != false else { continue }
        #if os(iOS)
          content.formats[type] = board.data(forPasteboardType: id)
        #else
          content.formats[type] = board.data(forType: .init(id))
        #endif
      }
      return content
    }
    public func write(_ content: ClipboardContent) throws {
      #if os(iOS)
        var item: [String: Any] = [:]
        for (type, data) in content.formats { item[try identifier(type)] = data }
        board.setItems([item])
      #else
        let item = NSPasteboardItem()
        for (type, data) in content.formats {
          guard item.setData(data, forType: .init(try identifier(type))) else {
            throw DeviceError.unavailable
          }
        }
        clear()
        guard board.writeObjects([item]) else { throw DeviceError.unavailable }
      #endif
    }
    public func clear() {
      #if os(iOS)
        board.items = []
      #else
        board.clearContents()
      #endif
    }
  }
#endif

public enum CalendarAuthorization: Sendable { case granted, denied, limited, prompt, unsupported }
public struct CalendarCapabilities: Sendable {
  public let supported, canRead, canWrite, supportsReminders, supportsRecurrence,
    supportsAttendees: Bool
  public init(
    supported: Bool, canRead: Bool, canWrite: Bool, supportsReminders: Bool,
    supportsRecurrence: Bool, supportsAttendees: Bool
  ) {
    self.supported = supported
    self.canRead = canRead
    self.canWrite = canWrite
    self.supportsReminders = supportsReminders
    self.supportsRecurrence = supportsRecurrence
    self.supportsAttendees = supportsAttendees
  }
}
public struct HostCalendar: Sendable, Equatable, Identifiable {
  public enum Kind: Sendable { case local, subscription, birthday, exchange, google, other }
  public let id, title: String
  public var color, accountName: String?
  public var readOnly, visible: Bool
  public var kind: Kind
  public init(
    id: String, title: String, readOnly: Bool = false, visible: Bool = true, kind: Kind = .local,
    color: String? = nil, accountName: String? = nil
  ) {
    self.id = id
    self.title = title
    self.readOnly = readOnly
    self.visible = visible
    self.kind = kind
    self.color = color
    self.accountName = accountName
  }
}

public struct DeviceEvent: Sendable, Equatable, Identifiable {
  public struct Attendee: Sendable, Equatable {
    public enum Status: Sendable { case pending, accepted, declined, tentative }
    public var email: String
    public var name: String?
    public var status: Status
    public var organizer, optional: Bool
    public init(
      email: String, name: String? = nil, status: Status = .pending, organizer: Bool = false,
      optional: Bool = false
    ) {
      self.email = email
      self.name = name
      self.status = status
      self.organizer = organizer
      self.optional = optional
    }
  }
  public struct Reminder: Sendable, Equatable {
    public enum Method: Sendable { case alert, email, sms }
    public var minutes: Int
    public var method: Method
    public init(_ minutes: Int, method: Method = .alert) {
      self.minutes = minutes
      self.method = method
    }
  }
  public struct Recurrence: Sendable, Equatable {
    public enum Frequency: Sendable { case daily, weekly, monthly, yearly }
    public var frequency: Frequency
    public var interval: Int
    public var end: Date?
    public var count: Int?
    public var weekdays: [Int] = []
    public var monthDays: [Int] = []
    public var months: [Int] = []
    public init(_ frequency: Frequency, interval: Int = 1, end: Date? = nil, count: Int? = nil) {
      self.frequency = frequency
      self.interval = interval
      self.end = end
      self.count = count
    }
  }
  public enum Status: Sendable { case confirmed, tentative, cancelled }
  public enum Availability: Sendable { case busy, free, tentative }
  public var id: String { event.id }
  public var calendarID: String
  public var event: Schedule.Event
  public var details, location, notes: String?
  public var timeZone: TimeZone?
  public var url: URL?
  public var attendees: [Attendee] = []
  public var organizer: Attendee?
  public var reminders: [Reminder] = []
  public var recurrence: Recurrence?
  public var status: Status?
  public var availability: Availability?
  public init(calendarID: String, event: Schedule.Event) {
    self.calendarID = calendarID
    self.event = event
  }

  public func validate() throws {
    guard !event.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      event.start.timeIntervalSinceReferenceDate.isFinite,
      event.end.timeIntervalSinceReferenceDate.isFinite,
      event.end > event.start, reminders.allSatisfy({ $0.minutes >= 0 })
    else { throw DeviceError.invalidEvent }
    if let rule = recurrence {
      guard rule.interval > 0, (rule.count ?? 1) > 0, rule.count == nil || rule.end == nil,
        rule.end.map({ $0 >= event.start }) ?? true,
        rule.weekdays.allSatisfy((1...7).contains),
        rule.monthDays.allSatisfy({ (-31...31).contains($0) && $0 != 0 }),
        rule.months.allSatisfy((1...12).contains)
      else { throw DeviceError.invalidEvent }
    }
  }
  public func overlaps(_ other: Self) -> Bool {
    event.start < other.event.end && event.end > other.event.start
  }
  public var durationMinutes: Int {
    let minutes = (event.end.timeIntervalSince(event.start) / 60).rounded()
    return Int(exactly: minutes) ?? 0
  }
  public func timeRange(locale: Locale = .current, calendar: Calendar = .current) -> String {
    guard event.start.timeIntervalSinceReferenceDate.isFinite,
      event.end.timeIntervalSinceReferenceDate.isFinite
    else { return "" }
    var calendar = calendar
    if let timeZone { calendar.timeZone = timeZone }
    let sameDay = calendar.isDate(event.start, inSameDayAs: event.end)
    let formatter = DateFormatter()
    formatter.locale = locale
    formatter.calendar = calendar
    formatter.timeZone = calendar.timeZone
    formatter.setLocalizedDateFormatFromTemplate(
      event.allDay ? (sameDay ? "EEEMMMd" : "MMMd") : sameDay ? "jm" : "MMMdjm")
    let first = formatter.string(from: event.start)
    if event.allDay && sameDay { return first }
    return first + " - " + formatter.string(from: event.end)
  }
  public static func quick(
    _ text: String, calendarID: String, now: Date = Date(), calendar: Calendar = .current
  ) -> Self? {
    let keyword = text.range(
      of: #"(?:^|\s)(at|on|tomorrow|today)(?:\s|$)"#,
      options: [.regularExpression, .caseInsensitive])
    let title = text[..<(keyword?.lowerBound ?? text.endIndex)].trimmingCharacters(
      in: .whitespacesAndNewlines)
    guard !title.isEmpty, let start = calendar.dateInterval(of: .hour, for: now)?.end,
      let end = calendar.date(byAdding: .hour, value: 1, to: start)
    else { return nil }
    return .init(
      calendarID: calendarID,
      event: .init(id: UUID().uuidString, title: title, start: start, end: end))
  }
}

public struct EventQuery: Sendable {
  public var calendarIDs: Set<String>?
  public var interval: DateInterval?
  public var query: String?
  public var limit: Int?
  public init(
    calendarIDs: Set<String>? = nil, interval: DateInterval? = nil, query: String? = nil,
    limit: Int? = nil
  ) {
    self.calendarIDs = calendarIDs
    self.interval = interval
    self.query = query
    self.limit = limit
  }
  public func matching(_ events: [DeviceEvent]) -> [DeviceEvent] {
    let matches = events.filter { item in
      if let ids = calendarIDs, !ids.contains(item.calendarID) { return false }
      if let interval, item.event.start >= interval.end || item.event.end <= interval.start {
        return false
      }
      if let query, !query.isEmpty {
        return [item.event.title, item.details, item.location, item.notes].compactMap { $0 }
          .contains { $0.localizedCaseInsensitiveContains(query) }
      }
      return true
    }.sorted { ($0.event.start, $0.id) < ($1.event.start, $1.id) }
    return Array(matches.prefix(max(0, limit ?? matches.count)))
  }
}

@MainActor public protocol CalendarBackend: Sendable {
  var permission: CalendarAuthorization { get }
  var capabilities: CalendarCapabilities { get }
  var calendars: [HostCalendar] { get }
  var defaultCalendarID: String? { get }
  func request() async throws -> CalendarAuthorization
  func load(_ query: EventQuery) throws -> [DeviceEvent]
  func find(_ id: String) throws -> DeviceEvent?
  func save(_ item: DeviceEvent, creating: Bool) throws -> DeviceEvent
  func delete(_ item: DeviceEvent) throws
}

@MainActor public final class DeviceEventStore: DeviceCalendar {
  public enum Destination: Sendable, Equatable {
    case calendar(Date)
    case event(DeviceEvent)
    case settings
  }
  private let backend: any CalendarBackend
  private let present: (Destination) async throws -> Void
  public init(_ backend: any CalendarBackend, present: @escaping (Destination) async throws -> Void)
  {
    self.backend = backend
    self.present = present
  }
  public var permission: CalendarAuthorization { backend.permission }
  public var capabilities: CalendarCapabilities { backend.capabilities }
  public var calendars: [HostCalendar] { capabilities.canRead ? backend.calendars : [] }
  public func request() async throws -> CalendarAuthorization { try await backend.request() }
  public func requestPermission() async throws -> Bool { try await request() == .granted }
  public func query(_ options: EventQuery = .init()) throws -> [DeviceEvent] {
    guard capabilities.canRead else { throw DeviceError.denied }
    return try options.matching(backend.load(options))
  }
  public func events(in interval: DateInterval) -> [Schedule.Event] {
    (try? query(.init(interval: interval)).map(\.event)) ?? []
  }
  public func find(_ id: String, calendarID: String? = nil) throws -> DeviceEvent? {
    guard capabilities.canRead else { throw DeviceError.denied }
    guard let value = try backend.find(id), calendarID == nil || value.calendarID == calendarID
    else { return nil }
    return value
  }
  private func writable(_ id: String) throws {
    guard capabilities.canWrite else { throw DeviceError.denied }
    guard let calendar = backend.calendars.first(where: { $0.id == id }) else {
      throw DeviceError.missing
    }
    guard !calendar.readOnly else { throw DeviceError.denied }
  }
  @discardableResult public func createEvent(_ item: DeviceEvent) throws -> DeviceEvent {
    try writable(item.calendarID)
    try item.validate()
    return try backend.save(item, creating: true)
  }
  @discardableResult public func updateEvent(
    _ id: String, change: (inout DeviceEvent) throws -> Void
  ) throws -> DeviceEvent {
    guard var item = try find(id) else { throw DeviceError.missing }
    try writable(item.calendarID)
    try change(&item)
    guard item.id == id else { throw DeviceError.invalidEvent }
    try writable(item.calendarID)
    try item.validate()
    return try backend.save(item, creating: false)
  }
  public func deleteEvent(_ id: String, calendarID: String? = nil) throws {
    guard let existing = try find(id, calendarID: calendarID) else { throw DeviceError.missing }
    try writable(existing.calendarID)
    try backend.delete(existing)
  }
  public func create(_ event: Schedule.Event) throws -> String {
    guard let id = backend.defaultCalendarID else { throw DeviceError.unavailable }
    return try createEvent(.init(calendarID: id, event: event)).id
  }
  public func update(_ event: Schedule.Event) throws {
    try updateEvent(event.id) { $0.event = event }
  }
  public func remove(id: String) throws { try deleteEvent(id) }
  public func openCalendar(_ date: Date = Date()) async throws {
    try await present(.calendar(date))
  }
  public func openEvent(_ id: String) async throws {
    guard let event = try find(id) else { throw DeviceError.missing }
    try await present(.event(event))
  }
  public func openSettings() async throws { try await present(.settings) }
}

#if canImport(EventKit)
  import EventKit

  /// Requires NSCalendarsFullAccessUsageDescription. EventKit exposes participants for reading only.
  /// Existing complex alarms and recurrence rules are preserved on unrelated edits.
  @MainActor public final class AppleEventStore: CalendarBackend {
    private let store: EKEventStore
    public init(store: EKEventStore = EKEventStore()) { self.store = store }
    public var permission: CalendarAuthorization {
      switch EKEventStore.authorizationStatus(for: .event) {
      case .notDetermined: return .prompt
      case .fullAccess: return .granted
      case .writeOnly: return .limited
      case .denied, .restricted: return .denied
      default: return .unsupported
      }
    }
    public var capabilities: CalendarCapabilities {
      .init(
        supported: permission != .unsupported, canRead: permission == .granted,
        canWrite: permission == .granted,
        supportsReminders: true, supportsRecurrence: true, supportsAttendees: false)
    }
    public func request() async throws -> CalendarAuthorization {
      let _: Bool = try await withCheckedThrowingContinuation { continuation in
        store.requestFullAccessToEvents { granted, error in
          if let error {
            continuation.resume(throwing: error)
          } else {
            continuation.resume(returning: granted)
          }
        }
      }
      return permission
    }
    public var defaultCalendarID: String? { store.defaultCalendarForNewEvents?.calendarIdentifier }
    public var calendars: [HostCalendar] {
      guard capabilities.canRead else { return [] }
      return store.calendars(for: .event).map { value in
        let kind: HostCalendar.Kind
        switch value.type {
        case .local: kind = .local
        case .exchange: kind = .exchange
        case .subscription: kind = .subscription
        case .birthday: kind = .birthday
        default: kind = .other
        }
        let source: EKSource? = value.source
        return HostCalendar(
          id: value.calendarIdentifier, title: value.title,
          readOnly: !value.allowsContentModifications, kind: kind, accountName: source?.title)
      }
    }
    private func attendee(_ value: EKParticipant, organizer: Bool) -> DeviceEvent.Attendee {
      let status: DeviceEvent.Attendee.Status
      switch value.participantStatus {
      case .accepted: status = .accepted
      case .declined: status = .declined
      case .tentative: status = .tentative
      default: status = .pending
      }
      let email = value.url.absoluteString.replacingOccurrences(
        of: "mailto:", with: "", options: .anchored)
      return .init(
        email: email, name: value.name, status: status, organizer: organizer,
        optional: value.participantRole == .optional)
    }
    private func recurrence(_ value: EKRecurrenceRule) -> DeviceEvent.Recurrence? {
      let frequency: DeviceEvent.Recurrence.Frequency
      switch value.frequency {
      case .daily: frequency = .daily
      case .weekly: frequency = .weekly
      case .monthly: frequency = .monthly
      case .yearly: frequency = .yearly
      @unknown default: return nil
      }
      let count = value.recurrenceEnd?.occurrenceCount ?? 0
      var rule = DeviceEvent.Recurrence(
        frequency, interval: value.interval, end: value.recurrenceEnd?.endDate,
        count: count > 0 ? count : nil)
      rule.weekdays = value.daysOfTheWeek?.map { $0.dayOfTheWeek.rawValue } ?? []
      rule.monthDays = value.daysOfTheMonth?.map(\.intValue) ?? []
      rule.months = value.monthsOfTheYear?.map(\.intValue) ?? []
      return rule
    }
    private func nativeRule(_ rule: DeviceEvent.Recurrence) -> EKRecurrenceRule {
      let frequency: EKRecurrenceFrequency
      switch rule.frequency {
      case .daily: frequency = .daily
      case .weekly: frequency = .weekly
      case .monthly: frequency = .monthly
      case .yearly: frequency = .yearly
      }
      let end =
        rule.count.map { EKRecurrenceEnd(occurrenceCount: $0) }
        ?? rule.end.map { EKRecurrenceEnd(end: $0) }
      let days = rule.weekdays.compactMap { EKWeekday(rawValue: $0) }.map {
        EKRecurrenceDayOfWeek($0)
      }
      return EKRecurrenceRule(
        recurrenceWith: frequency, interval: rule.interval,
        daysOfTheWeek: days.isEmpty ? nil : days,
        daysOfTheMonth: rule.monthDays.isEmpty ? nil : rule.monthDays.map { NSNumber(value: $0) },
        monthsOfTheYear: rule.months.isEmpty ? nil : rule.months.map { NSNumber(value: $0) },
        weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil, end: end)
    }
    private func read(_ native: EKEvent) -> DeviceEvent? {
      let calendar: EKCalendar? = native.calendar
      guard let calendar, let id = native.eventIdentifier, let start = native.startDate,
        let end = native.endDate
      else { return nil }
      var item = DeviceEvent(
        calendarID: calendar.calendarIdentifier,
        event: .init(
          id: id, title: native.title ?? "", start: start, end: end, allDay: native.isAllDay))
      item.location = native.location
      item.notes = native.notes
      item.url = native.url
      item.timeZone = native.timeZone
      item.attendees = native.attendees?.map { attendee($0, organizer: false) } ?? []
      if let organizer = native.organizer { item.organizer = attendee(organizer, organizer: true) }
      item.reminders = (native.alarms ?? []).compactMap { alarm in
        guard alarm.absoluteDate == nil,
          let minutes = Int(exactly: (-alarm.relativeOffset / 60).rounded()), minutes >= 0
        else { return nil }
        return DeviceEvent.Reminder(minutes)
      }
      if let first = native.recurrenceRules?.first { item.recurrence = recurrence(first) }
      switch native.status {
      case .confirmed: item.status = .confirmed
      case .tentative: item.status = .tentative
      case .canceled: item.status = .cancelled
      default: break
      }
      switch native.availability {
      case .busy: item.availability = .busy
      case .free: item.availability = .free
      case .tentative: item.availability = .tentative
      default: break
      }
      return item
    }
    public func load(_ query: EventQuery) throws -> [DeviceEvent] {
      guard capabilities.canRead else { throw DeviceError.denied }
      let calendars = store.calendars(for: .event).filter {
        query.calendarIDs?.contains($0.calendarIdentifier) ?? true
      }
      guard !calendars.isEmpty else { return [] }
      let now = Date()
      let interval =
        query.interval
        ?? DateInterval(
          start: now.addingTimeInterval(-365 * 86400), end: now.addingTimeInterval(365 * 86400))
      guard interval.duration > 0, interval.duration <= 4 * 365 * 86400 else {
        throw DeviceError.invalidEvent
      }
      let predicate = store.predicateForEvents(
        withStart: interval.start, end: interval.end, calendars: calendars)
      return store.events(matching: predicate).compactMap { read($0) }
    }
    public func find(_ id: String) throws -> DeviceEvent? {
      guard capabilities.canRead else { throw DeviceError.denied }
      return store.event(withIdentifier: id).flatMap { read($0) }
    }
    public func save(_ item: DeviceEvent, creating: Bool) throws -> DeviceEvent {
      try item.validate()
      guard capabilities.canWrite, let target = store.calendar(withIdentifier: item.calendarID),
        target.allowsContentModifications
      else { throw DeviceError.denied }
      let native: EKEvent
      if creating {
        native = EKEvent(eventStore: store)
      } else if let existing = store.event(withIdentifier: item.id) {
        native = existing
      } else {
        throw DeviceError.missing
      }
      let previous = creating ? nil : read(native)
      guard item.attendees == (previous?.attendees ?? []), item.organizer == previous?.organizer,
        item.status == previous?.status, item.reminders.allSatisfy({ $0.method == .alert })
      else { throw DeviceError.unavailable }
      native.calendar = target
      native.title = item.event.title
      native.isAllDay = item.event.allDay
      native.startDate = item.event.start
      native.endDate = item.event.end
      native.location = item.location
      native.timeZone = item.timeZone
      native.url = item.url
      native.notes = [item.details, item.notes].compactMap { $0 }.joined(separator: "\n")
      if item.reminders != (previous?.reminders ?? []) {
        native.alarms = item.reminders.map { EKAlarm(relativeOffset: -Double($0.minutes) * 60) }
      }
      if item.recurrence != previous?.recurrence {
        native.recurrenceRules = item.recurrence.map { [nativeRule($0)] }
      }
      switch item.availability {
      case .busy: native.availability = .busy
      case .free: native.availability = .free
      case .tentative: native.availability = .tentative
      case nil: break
      }
      try store.save(native, span: .thisEvent)
      guard let result = read(native) else { throw DeviceError.missing }
      return result
    }
    public func delete(_ item: DeviceEvent) throws {
      guard capabilities.canWrite else { throw DeviceError.denied }
      guard let native = store.event(withIdentifier: item.id),
        native.calendar.calendarIdentifier == item.calendarID
      else { throw DeviceError.missing }
      try store.remove(native, span: .thisEvent)
    }
  }
#endif
