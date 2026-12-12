import Foundation
import MoleculeCore

/// The complete device provider is a refinement of the small schedule import
/// surface. Both clients use the same `device-calendar` registry slot.
@MainActor public protocol DeviceCalendarProvider: DeviceCalendar {
  var permission: CalendarAuthorization { get }
  var capabilities: CalendarCapabilities { get }
  var calendars: [HostCalendar] { get }
  func request() async throws -> CalendarAuthorization
  func query(_ options: EventQuery) throws -> [DeviceEvent]
  func find(_ id: String, calendarID: String?) throws -> DeviceEvent?
  func createEvent(_ item: DeviceEvent) throws -> DeviceEvent
  func updateEvent(_ id: String, change: (inout DeviceEvent) throws -> Void) throws -> DeviceEvent
  func deleteEvent(_ id: String, calendarID: String?) throws
  func openCalendar(_ date: Date) async throws
  func openEvent(_ id: String) async throws
  func openSettings() async throws
}
extension DeviceEventStore: DeviceCalendarProvider {}

public struct CalendarProviderMissing: LocalizedError {
  public var errorDescription: String? {
    t(
      "calendar.error.noProvider",
      defaultValue:
        "@molecule/app-device-calendar requires a calendar provider. Call setProvider() first.")
  }
}

/// JSON-compatible event input and partial update. Wire weekdays start at
/// Sunday=0. Foundation and EventKit weekdays start at Sunday=1.
public struct CalendarEventInput: Codable, Sendable {
  public struct Attendee: Codable, Sendable {
    public var email: String
    public var name, status: String?
    public var isOrganizer, isOptional: Bool?
    public init(
      email: String, name: String? = nil, status: String? = nil, isOrganizer: Bool? = nil,
      isOptional: Bool? = nil
    ) {
      self.email = email
      self.name = name
      self.status = status
      self.isOrganizer = isOrganizer
      self.isOptional = isOptional
    }
    fileprivate init(_ value: DeviceEvent.Attendee) {
      self.init(
        email: value.email, name: value.name, status: String(describing: value.status),
        isOrganizer: value.organizer, isOptional: value.optional)
    }
    fileprivate func resolve() throws -> DeviceEvent.Attendee {
      let states: [String: DeviceEvent.Attendee.Status] = [
        "pending": .pending, "accepted": .accepted, "declined": .declined, "tentative": .tentative,
      ]
      guard let state = states[status ?? "pending"] else { throw DeviceError.invalidEvent }
      return .init(
        email: email, name: name, status: state, organizer: isOrganizer ?? false,
        optional: isOptional ?? false)
    }
  }
  public struct Reminder: Codable, Sendable {
    public var minutes: Int
    public var method: String?
    public init(minutes: Int, method: String? = nil) {
      self.minutes = minutes
      self.method = method
    }
    fileprivate func resolve() throws -> DeviceEvent.Reminder {
      let methods: [String: DeviceEvent.Reminder.Method] = [
        "alert": .alert, "email": .email, "sms": .sms,
      ]
      guard let method = methods[method ?? "alert"] else { throw DeviceError.invalidEvent }
      return .init(minutes, method: method)
    }
  }
  public struct Recurrence: Codable, Sendable {
    public var frequency: String
    public var interval, count: Int?
    public var endDate: String?
    public var daysOfWeek, daysOfMonth, months: [Int]?
    public init(frequency: String) { self.frequency = frequency }
    fileprivate init(_ rule: DeviceEvent.Recurrence) {
      frequency = String(describing: rule.frequency)
      interval = rule.interval
      count = rule.count
      endDate = rule.end.map(CalendarEventInput.format)
      daysOfWeek = rule.weekdays.map { $0 - 1 }
      daysOfMonth = rule.monthDays
      months = rule.months
    }
    fileprivate func resolve() throws -> DeviceEvent.Recurrence {
      let frequencies: [String: DeviceEvent.Recurrence.Frequency] = [
        "daily": .daily, "weekly": .weekly, "monthly": .monthly, "yearly": .yearly,
      ]
      guard let frequency = frequencies[frequency], (daysOfWeek ?? []).allSatisfy((0...6).contains),
        (daysOfMonth ?? []).allSatisfy((1...31).contains)
      else { throw DeviceError.invalidEvent }
      var rule = DeviceEvent.Recurrence(
        frequency, interval: interval ?? 1, end: try endDate.map(CalendarEventInput.date),
        count: count)
      rule.weekdays = (daysOfWeek ?? []).map { $0 + 1 }
      rule.monthDays = daysOfMonth ?? []
      rule.months = months ?? []
      return rule
    }
  }
  public var id, calendarId, title, description, location, startDate, endDate, timezone, url,
    notes: String?
  public var allDay: Bool?
  public var attendees: [Attendee]?
  public var organizer: Attendee?
  public var reminders: [Reminder]?
  public var recurrence: Recurrence?
  public var status, availability: String?
  public init() {}
  public init(_ value: DeviceEvent) {
    id = value.id
    calendarId = value.calendarID
    title = value.event.title
    description = value.details
    location = value.location
    startDate = Self.format(value.event.start)
    endDate = Self.format(value.event.end)
    timezone = value.timeZone?.identifier
    url = value.url?.absoluteString
    notes = value.notes
    allDay = value.event.allDay
    attendees = value.attendees.map(Attendee.init)
    organizer = value.organizer.map(Attendee.init)
    reminders = value.reminders.map {
      .init(minutes: $0.minutes, method: String(describing: $0.method))
    }
    recurrence = value.recurrence.map(Recurrence.init)
    status = value.status.map { String(describing: $0) }
    availability = value.availability.map { String(describing: $0) }
  }
  private static func format(_ date: Date) -> String {
    Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(date)
  }
  fileprivate static func date(_ string: String) throws -> Date {
    if let exact = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(string) {
      return exact
    }
    if let plain = try? Date.ISO8601FormatStyle().parse(string) { return plain }
    throw DeviceError.invalidEvent
  }
  public func resolve(updating prior: DeviceEvent? = nil) throws -> DeviceEvent {
    guard let calendarId = calendarId ?? prior?.calendarID, !calendarId.isEmpty,
      let title = title ?? prior?.event.title,
      let start = try startDate.map(Self.date) ?? prior?.event.start,
      let end = try endDate.map(Self.date) ?? prior?.event.end,
      let allDay = allDay ?? prior?.event.allDay,
      prior == nil || id == nil || id == prior?.id
    else { throw DeviceError.invalidEvent }
    let event = Schedule.Event(
      id: id ?? prior?.id ?? UUID().uuidString, title: title, start: start, end: end, allDay: allDay
    )
    var value = prior ?? DeviceEvent(calendarID: calendarId, event: event)
    value.calendarID = calendarId
    value.event = event
    if let description { value.details = description }
    if let notes { value.notes = notes }
    if let location { value.location = location }
    if let timezone {
      guard let zone = TimeZone(identifier: timezone) else { throw DeviceError.invalidEvent }
      value.timeZone = zone
    }
    if let url {
      guard let target = URL(string: url), target.scheme != nil else {
        throw DeviceError.invalidEvent
      }
      value.url = target
    }
    if let attendees { value.attendees = try attendees.map { try $0.resolve() } }
    if let organizer { value.organizer = try organizer.resolve() }
    if let reminders { value.reminders = try reminders.map { try $0.resolve() } }
    if let recurrence { value.recurrence = try recurrence.resolve() }
    if let status {
      let states: [String: DeviceEvent.Status] = [
        "confirmed": .confirmed, "tentative": .tentative, "cancelled": .cancelled,
      ]
      guard let state = states[status] else { throw DeviceError.invalidEvent }
      value.status = state
    }
    if let availability {
      let options: [String: DeviceEvent.Availability] = [
        "busy": .busy, "free": .free, "tentative": .tentative,
      ]
      guard let option = options[availability] else { throw DeviceError.invalidEvent }
      value.availability = option
    }
    try value.validate()
    return value
  }
}

public struct CalendarQueryOptions: Codable, Sendable {
  public var calendarIds: [String]?
  public var startDate, endDate, query: String?
  public var limit: Int?
  public init(
    calendarIds: [String]? = nil, startDate: String? = nil, endDate: String? = nil,
    query: String? = nil, limit: Int? = nil
  ) {
    self.calendarIds = calendarIds
    self.startDate = startDate
    self.endDate = endDate
    self.query = query
    self.limit = limit
  }
  /// EventKit requires finite predicates. Split large ranges and apply the
  /// caller's limit after deduplicating events that span a predicate boundary.
  @MainActor public func load(from provider: any DeviceCalendarProvider) throws -> [DeviceEvent] {
    let start = try startDate.map(CalendarEventInput.date)
    let end = try endDate.map(CalendarEventInput.date)
    let ids = calendarIds.map(Set.init)
    let request = EventQuery(calendarIDs: ids, query: query, limit: limit)
    guard start != nil || end != nil else { return try provider.query(request) }
    let span: TimeInterval = 4 * 365 * 86400
    var cursor = start ?? (end ?? .distantFuture).addingTimeInterval(-span)
    let stop = end ?? cursor.addingTimeInterval(span)
    guard cursor < stop else { throw DeviceError.invalidEvent }
    var events: [DeviceEvent] = []
    struct Key: Hashable {
      let calendar, id: String
      let start: Date
    }
    var seen = Set<Key>()
    while cursor < stop {
      let upper = min(stop, cursor.addingTimeInterval(span))
      let part = EventQuery(
        calendarIDs: ids, interval: .init(start: cursor, end: upper), query: query)
      for event in try provider.query(part) {
        if seen.insert(.init(calendar: event.calendarID, id: event.id, start: event.event.start))
          .inserted
        {
          events.append(event)
        }
      }
      if let limit, events.count >= limit { break }
      cursor = upper
    }
    return request.matching(events)
  }
}

@MainActor public struct DeviceCalendarClient {
  private let registry: BondRegistry
  public init(_ registry: BondRegistry) { self.registry = registry }
  public func setProvider(_ provider: (any DeviceCalendarProvider)?) async {
    await registry.setProvider(DeviceBonds.calendar, provider)
  }
  public func hasProvider() async -> Bool {
    await registry.getProvider(DeviceBonds.calendar) is any DeviceCalendarProvider
  }
  public func getProvider() async throws -> any DeviceCalendarProvider {
    guard
      let provider = await registry.getProvider(DeviceBonds.calendar) as? any DeviceCalendarProvider
    else { throw CalendarProviderMissing() }
    return provider
  }
  public func getCalendars() async throws -> [HostCalendar] { try await getProvider().calendars }
  public func getEvents(_ options: CalendarQueryOptions = .init()) async throws -> [DeviceEvent] {
    try await options.load(from: getProvider())
  }
  public func getEventByID(_ id: String, calendarID: String) async throws -> DeviceEvent? {
    try await getProvider().find(id, calendarID: calendarID)
  }
  public func createEvent(_ input: CalendarEventInput) async throws -> DeviceEvent {
    try await getProvider().createEvent(input.resolve())
  }
  public func updateEvent(_ id: String, _ input: CalendarEventInput) async throws -> DeviceEvent {
    try await getProvider().updateEvent(id) { $0 = try input.resolve(updating: $0) }
  }
  public func deleteEvent(_ id: String, calendarID: String) async throws {
    try await getProvider().deleteEvent(id, calendarID: calendarID)
  }
  public func openCalendar(_ date: Date = Date()) async throws {
    try await getProvider().openCalendar(date)
  }
  public func openEvent(_ id: String) async throws { try await getProvider().openEvent(id) }
  public func openSettings() async throws { try await getProvider().openSettings() }
  public func getPermissionStatus() async throws -> CalendarAuthorization {
    try await getProvider().permission
  }
  public func requestPermission() async throws -> CalendarAuthorization {
    try await getProvider().request()
  }
  public func getCapabilities() async throws -> CalendarCapabilities {
    try await getProvider().capabilities
  }
}

#if canImport(UIKit) && canImport(EventKitUI) && os(iOS)
  import EventKit
  import EventKitUI
  import UIKit

  /// Requires NSCalendarsFullAccessUsageDescription. Keep presentation and
  /// event queries on one EKEventStore so native identifiers resolve correctly.
  extension DeviceEventStore {
    public static func apple(
      presenting presenter: UIViewController, store: EKEventStore = EKEventStore()
    ) -> DeviceEventStore {
      DeviceEventStore(AppleEventStore(store: store)) { [weak presenter] destination in
        let target: String
        switch destination {
        case .settings: target = UIApplication.openSettingsURLString
        case .calendar(let date):
          guard let offset = Int(exactly: date.timeIntervalSinceReferenceDate.rounded()) else {
            throw DeviceError.invalidEvent
          }
          target = "calshow:\(offset)"
        case .event(let event):
          guard let presenter, presenter.presentedViewController == nil else {
            throw DeviceError.unavailable
          }
          guard let native = store.event(withIdentifier: event.id) else {
            throw DeviceError.missing
          }
          let detail = EKEventViewController()
          detail.event = native
          detail.allowsEditing = false
          detail.navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .done,
            primaryAction: UIAction { [weak detail] _ in
              detail?.dismiss(animated: true)
            })
          presenter.present(UINavigationController(rootViewController: detail), animated: true)
          return
        }
        guard let url = URL(string: target), await UIApplication.shared.open(url) else {
          throw DeviceError.unavailable
        }
      }
    }
  }
#endif
