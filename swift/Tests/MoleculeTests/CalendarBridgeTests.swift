import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

@MainActor private final class CalendarBridgeFixture: CalendarBackend {
  var permission: CalendarAuthorization = .prompt
  var capabilities: CalendarCapabilities {
    .init(
      supported: true, canRead: permission == .granted,
      canWrite: permission == .granted || permission == .limited, supportsReminders: true,
      supportsRecurrence: true, supportsAttendees: true)
  }
  var calendars: [HostCalendar] = [
    .init(id: "work", title: "Work", kind: .exchange, color: "#223344", accountName: "Business"),
    .init(id: "feed", title: "Holidays", readOnly: true, kind: .subscription),
  ]
  var defaultCalendarID: String? = "work"
  var items: [String: DeviceEvent] = [:]
  var queries: [EventQuery] = []
  func request() async throws -> CalendarAuthorization {
    if permission == .prompt { permission = .granted }
    return permission
  }
  func load(_ query: EventQuery) throws -> [DeviceEvent] {
    queries.append(query)
    return Array(items.values)
  }
  func find(_ id: String) throws -> DeviceEvent? { items[id] }
  func save(_ item: DeviceEvent, creating: Bool) throws -> DeviceEvent {
    guard creating == (items[item.id] == nil) else { throw DeviceError.invalidEvent }
    items[item.id] = item
    return item
  }
  func delete(_ item: DeviceEvent) throws { items[item.id] = nil }
}

final class CalendarBridgeTests: XCTestCase {
  private func input() throws -> CalendarEventInput {
    let data = Data(
      """
      {
        "calendarId":"work","title":"Review","allDay":false,
        "startDate":"2026-03-22T10:00:00.500Z","endDate":"2026-03-22T11:00:00.500Z",
        "description":"Planning","notes":"Detailed notes","location":"Conference room",
        "timezone":"America/New_York","url":"https://example.test/event",
        "attendees":[{"email":"a@example.test","status":"accepted","isOptional":true}],
        "organizer":{"email":"coordinator@example.test","isOrganizer":true},
        "reminders":[{"minutes":5},{"minutes":60,"method":"sms"}],
        "recurrence":{"frequency":"weekly","daysOfWeek":[0,3,6],"count":4},
        "status":"confirmed","availability":"busy"
      }
      """.utf8)
    return try JSONDecoder().decode(CalendarEventInput.self, from: data)
  }

  @MainActor func testDeviceCalendarBridge() async throws {
    let registry = BondRegistry()
    let client = DeviceCalendarClient(registry)
    let feature = Bond<any DeviceCalendar>("calendar")
    let other = DeviceEventStore(CalendarBridgeFixture(), present: { _ in })
    await registry.bond(feature, other)
    let before = await client.hasProvider()
    XCTAssertFalse(before)
    do {
      _ = try await client.getProvider()
      XCTFail("Calendar feature should not satisfy device binding")
    } catch { XCTAssertTrue(error.localizedDescription.contains("@molecule/app-device-calendar")) }
    let backend = CalendarBridgeFixture()
    var destinations: [DeviceEventStore.Destination] = []
    let store = DeviceEventStore(backend, present: { destinations.append($0) })
    await client.setProvider(store)
    let after = await client.hasProvider()
    XCTAssertTrue(after)
    let permission = try await client.getPermissionStatus()
    XCTAssertEqual(permission, .prompt)
    let granted = try await client.requestPermission()
    XCTAssertEqual(granted, .granted)
    let calendars = try await client.getCalendars()
    XCTAssertEqual(calendars, backend.calendars)
    let created = try await client.createEvent(input())
    XCTAssertEqual(created.recurrence?.weekdays, [1, 4, 7])
    XCTAssertEqual(created.attendees.first?.status, .accepted)
    XCTAssertEqual(created.organizer?.organizer, true)
    XCTAssertEqual(created.reminders, [.init(5), .init(60, method: .sms)])
    XCTAssertEqual(created.durationMinutes, 60)
    let roundtrip = try JSONDecoder().decode(
      CalendarEventInput.self, from: JSONEncoder().encode(CalendarEventInput(created)))
    XCTAssertEqual(roundtrip.startDate, "2026-03-22T10:00:00.500Z")
    XCTAssertEqual(roundtrip.recurrence?.daysOfWeek, [0, 3, 6])
    XCTAssertEqual(try roundtrip.resolve(), created)
    let hidden = try await client.getEventByID(created.id, calendarID: "feed")
    XCTAssertNil(hidden)
    let fetched = try await client.getEventByID(created.id, calendarID: "work")
    XCTAssertEqual(fetched, created)
    var patch = CalendarEventInput()
    patch.status = "tentative"
    patch.location = "Hall"
    patch.attendees = []
    let updated = try await client.updateEvent(created.id, patch)
    XCTAssertEqual(updated.status, .tentative)
    XCTAssertEqual(updated.location, "Hall")
    XCTAssertTrue(updated.attendees.isEmpty)
    XCTAssertEqual(updated.reminders, created.reminders)
    XCTAssertEqual(updated.recurrence, created.recurrence)
    XCTAssertEqual(updated.event, created.event)
    let events = try await client.getEvents(
      .init(calendarIds: ["work"], startDate: "2026-03-01T10:00:00Z", query: "hall", limit: 1))
    XCTAssertEqual(events, [updated])
    try await client.openCalendar(created.event.start)
    try await client.openEvent(created.id)
    try await client.openSettings()
    XCTAssertEqual(destinations, [.calendar(created.event.start), .event(updated), .settings])
    try await client.deleteEvent(created.id, calendarID: "work")
    XCTAssertTrue(backend.items.isEmpty)
    backend.permission = .limited
    let limited = try await client.requestPermission()
    XCTAssertEqual(limited, .limited)
    let caps = try await client.getCapabilities()
    XCTAssertTrue(caps.canWrite)
    XCTAssertFalse(caps.canRead)
    await client.setProvider(nil)
    let retained = await registry.getProvider(feature)
    XCTAssertTrue(retained as? DeviceEventStore === other)
    let unbound = await registry.getProvider(DeviceBonds.calendar)
    XCTAssertNil(unbound)
  }

  @MainActor func testDeviceCalendarQueryRanges() async throws {
    let backend = CalendarBridgeFixture()
    backend.permission = .granted
    let store = DeviceEventStore(backend, present: { _ in })
    var event = try input().resolve()
    event.event.start = try Date.ISO8601FormatStyle().parse("2023-12-01T00:00:00Z")
    event.event.end = try Date.ISO8601FormatStyle().parse("2024-01-03T00:00:00Z")
    try store.createEvent(event)
    let options = CalendarQueryOptions(
      startDate: "2020-01-01T00:00:00Z", endDate: "2029-01-01T00:00:00Z")
    XCTAssertEqual(try options.load(from: store), [event])
    XCTAssertEqual(backend.queries.count, 3)
    XCTAssertEqual(backend.queries[0].interval?.end, backend.queries[1].interval?.start)
    XCTAssertEqual(try CalendarQueryOptions(endDate: "2023-01-01T00:00:00Z").load(from: store), [])
    XCTAssertThrowsError(try CalendarQueryOptions(startDate: "bad").load(from: store))
    XCTAssertThrowsError(
      try CalendarQueryOptions(startDate: options.endDate, endDate: options.startDate).load(
        from: store))
    var invalid = try input()
    invalid.recurrence?.daysOfWeek = [-1, 7]
    XCTAssertThrowsError(try invalid.resolve())
    invalid.recurrence?.daysOfWeek = [0]
    invalid.recurrence?.daysOfMonth = [0]
    XCTAssertThrowsError(try invalid.resolve())
    invalid.recurrence = nil
    invalid.timezone = "not/a/timezone"
    XCTAssertThrowsError(try invalid.resolve())
  }
}
