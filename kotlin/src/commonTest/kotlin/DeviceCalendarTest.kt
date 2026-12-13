@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlinx.datetime.TimeZone
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.time.Instant

class DeviceCalendarTest {
  private class InMemoryDeviceCalendarProvider : DeviceCalendarProvider {
    val calendars =
      mutableListOf(
        DeviceCalendar(
          id = "cal-1",
          title = "Personal",
          color = "#007AFF",
          readOnly = false,
          type = DeviceCalendarType.Local,
          accountName = "Local Account",
          visible = true,
        ),
      )
    val events = mutableListOf<DeviceCalendarEvent>()
    var permission: CalendarPermissionStatus = CalendarPermissionStatus.Prompt
    var lastOpenedDate: Instant? = null
    var lastOpenedEventId: String? = null
    var settingsOpened = false
    private var nextId = 1

    override suspend fun getCalendars(): List<DeviceCalendar> = calendars.toList()

    override suspend fun getEvents(options: DeviceCalendarEventQueryOptions?): List<DeviceCalendarEvent> {
      var list = events.toList()
      if (options?.calendarIds != null) {
        val ids = options.calendarIds.toSet()
        list = list.filter { it.calendarId in ids }
      }
      if (options?.query != null) {
        val q = options.query.lowercase()
        list = list.filter { q in it.title.lowercase() || (it.description?.lowercase()?.contains(q) == true) }
      }
      if (options?.limit != null) {
        list = list.take(options.limit)
      }
      return list
    }

    override suspend fun getEventById(
      eventId: String,
      calendarId: String,
    ): DeviceCalendarEvent? = events.firstOrNull { it.id == eventId && it.calendarId == calendarId }

    override suspend fun createEvent(event: DeviceCalendarEventInput): DeviceCalendarEvent {
      val created =
        DeviceCalendarEvent(
          id = event.id ?: "evt-${nextId++}",
          calendarId = event.calendarId,
          title = event.title,
          description = event.description,
          location = event.location,
          startDate = event.startDate,
          endDate = event.endDate,
          allDay = event.allDay,
          timezone = event.timezone,
          url = event.url,
          notes = event.notes,
          attendees = event.attendees,
          reminders = event.reminders,
          recurrence = event.recurrence,
          status = event.status,
          availability = event.availability,
          organizer = event.organizer,
        )
      events.add(created)
      return created
    }

    override suspend fun updateEvent(
      eventId: String,
      event: DeviceCalendarEventPatch,
    ): DeviceCalendarEvent {
      val index = events.indexOfFirst { it.id == eventId }
      require(index >= 0) { "Event not found: $eventId" }
      val current = events[index]
      val updated =
        current.copy(
          calendarId = event.calendarId ?: current.calendarId,
          title = event.title ?: current.title,
          description = event.description ?: current.description,
          location = event.location ?: current.location,
          startDate = event.startDate ?: current.startDate,
          endDate = event.endDate ?: current.endDate,
          allDay = event.allDay ?: current.allDay,
          status = event.status ?: current.status,
        )
      events[index] = updated
      return updated
    }

    override suspend fun deleteEvent(
      eventId: String,
      calendarId: String,
    ) {
      events.removeAll { it.id == eventId && it.calendarId == calendarId }
    }

    override suspend fun openCalendar(date: Instant?) {
      lastOpenedDate = date
    }

    override suspend fun openEvent(eventId: String) {
      lastOpenedEventId = eventId
    }

    override suspend fun getPermissionStatus(): CalendarPermissionStatus = permission

    override suspend fun requestPermission(): CalendarPermissionStatus {
      permission = CalendarPermissionStatus.Granted
      return permission
    }

    override suspend fun openSettings() {
      settingsOpened = true
    }

    override suspend fun getCapabilities(): DeviceCalendarCapabilities =
      DeviceCalendarCapabilities(
        supported = true,
        canRead = true,
        canWrite = true,
        supportsReminders = true,
        supportsRecurrence = true,
        supportsAttendees = true,
      )
  }

  private fun sampleEvent(
    id: String = "evt-1",
    startDate: String = "2024-01-15T10:00:00Z",
    endDate: String = "2024-01-15T11:00:00Z",
    allDay: Boolean = false,
  ) = DeviceCalendarEvent(
    id = id,
    calendarId = "cal-1",
    title = "Team Meeting",
    startDate = startDate,
    endDate = endDate,
    allDay = allDay,
  )

  @Test
  fun deviceCalendarKeyIsIsolatedFromFeatureCalendarKey() {
    val registry = Registry()
    assertEquals("device-calendar", deviceCalendarKey.category)
    assertEquals("calendar", calendarKey.category)

    assertFailsWith<IllegalStateException> { registry.getProvider(deviceCalendarKey) }

    // Feature core first, then device calendar
    registry.bond(calendarKey, composeCalendar)
    assertFalse(registry.isBonded(deviceCalendarKey))
    val deviceProvider = InMemoryDeviceCalendarProvider()
    registry.bond(deviceCalendarKey, deviceProvider)
    assertSame(composeCalendar, registry.getProvider(calendarKey))
    assertSame(deviceProvider, registry.getProvider(deviceCalendarKey))

    // Reverse wiring order on fresh registry
    val reverseRegistry = Registry()
    reverseRegistry.bond(deviceCalendarKey, deviceProvider)
    assertFalse(reverseRegistry.isBonded(calendarKey))
    reverseRegistry.bond(calendarKey, composeCalendar)
    assertSame(deviceProvider, reverseRegistry.getProvider(deviceCalendarKey))
    assertSame(composeCalendar, reverseRegistry.getProvider(calendarKey))
  }

  @Test
  fun providerCrudPermissionsOpenAndCapabilitiesWork() =
    runTest {
      val registry = Registry()
      val provider = InMemoryDeviceCalendarProvider()
      registry.bond(deviceCalendarKey, provider)
      val cal = registry.getProvider(deviceCalendarKey)

      assertEquals(1, cal.getCalendars().size)
      assertEquals(CalendarPermissionStatus.Prompt, cal.getPermissionStatus())
      assertEquals(CalendarPermissionStatus.Granted, cal.requestPermission())

      val created =
        cal.createEvent(
          DeviceCalendarEventInput(
            calendarId = "cal-1",
            title = "Weekly Standup",
            location = "Room A",
            startDate = "2024-01-15T09:00:00Z",
            endDate = "2024-01-15T09:30:00Z",
            allDay = false,
            attendees =
              listOf(
                DeviceCalendarEventAttendee(
                  email = "alice@example.com",
                  name = "Alice",
                  status = DeviceCalendarAttendeeStatus.Accepted,
                  isOrganizer = true,
                ),
              ),
            reminders = listOf(DeviceCalendarEventReminder(minutes = 15, method = DeviceCalendarReminderMethod.Alert)),
            recurrence =
              DeviceCalendarRecurrenceRule(
                frequency = DeviceCalendarRecurrenceFrequency.Weekly,
                interval = 1,
                daysOfWeek = listOf(1, 3, 5),
              ),
            status = DeviceCalendarEventStatus.Confirmed,
            availability = DeviceCalendarAvailability.Busy,
          ),
        )
      assertEquals("evt-1", created.id)
      assertEquals(created, cal.getEventById("evt-1", "cal-1"))
      assertNull(cal.getEventById("missing", "cal-1"))

      val updated =
        cal.updateEvent(
          "evt-1",
          DeviceCalendarEventPatch(title = "Updated Standup", status = DeviceCalendarEventStatus.Cancelled),
        )
      assertEquals("Updated Standup", updated.title)
      assertEquals(DeviceCalendarEventStatus.Cancelled, updated.status)

      val queried = cal.getEvents(DeviceCalendarEventQueryOptions(calendarIds = listOf("cal-1"), query = "standup", limit = 5))
      assertEquals(1, queried.size)

      val targetInstant = Instant.parse("2024-01-15T00:00:00Z")
      cal.openCalendar(targetInstant)
      cal.openEvent("evt-1")
      cal.openSettings()
      assertEquals(targetInstant, provider.lastOpenedDate)
      assertEquals("evt-1", provider.lastOpenedEventId)
      assertTrue(provider.settingsOpened)

      val caps = cal.getCapabilities()
      assertTrue(
        caps.supported && caps.canRead && caps.canWrite && caps.supportsReminders && caps.supportsRecurrence && caps.supportsAttendees,
      )

      cal.deleteEvent("evt-1", "cal-1")
      assertNull(cal.getEventById("evt-1", "cal-1"))
    }

  @Test
  fun deviceEventsOverlapAndDurationHandleBoundariesAndInvalidDates() {
    val base = sampleEvent(startDate = "2024-01-15T10:00:00Z", endDate = "2024-01-15T11:00:00Z")
    val overlapping = sampleEvent(id = "evt-2", startDate = "2024-01-15T10:30:00Z", endDate = "2024-01-15T11:30:00Z")
    val disjoint = sampleEvent(id = "evt-3", startDate = "2024-01-15T12:00:00Z", endDate = "2024-01-15T13:00:00Z")
    val adjacent = sampleEvent(id = "evt-4", startDate = "2024-01-15T11:00:00Z", endDate = "2024-01-15T12:00:00Z")
    val inner = sampleEvent(id = "evt-5", startDate = "2024-01-15T10:15:00Z", endDate = "2024-01-15T10:45:00Z")
    val invalid = sampleEvent(id = "evt-6", startDate = "not-a-date", endDate = "2024-01-15T11:00:00Z")

    assertTrue(deviceEventsOverlap(base, overlapping))
    assertTrue(deviceEventsOverlap(base, inner))
    assertTrue(deviceEventsOverlap(inner, base))
    assertFalse(deviceEventsOverlap(base, disjoint))
    assertFalse(deviceEventsOverlap(base, adjacent))
    assertFalse(deviceEventsOverlap(invalid, base))

    assertEquals(60, deviceEventDurationMinutes(base))
    assertEquals(15, deviceEventDurationMinutes(sampleEvent(startDate = "2024-01-15T10:00:00Z", endDate = "2024-01-15T10:15:00Z")))
    assertEquals(480, deviceEventDurationMinutes(sampleEvent(startDate = "2024-01-15T09:00:00Z", endDate = "2024-01-15T17:00:00Z")))
    assertEquals(
      1440,
      deviceEventDurationMinutes(sampleEvent(startDate = "2024-01-15T00:00:00Z", endDate = "2024-01-16T00:00:00Z", allDay = true)),
    )
    assertEquals(0, deviceEventDurationMinutes(invalid))
  }

  @Test
  fun formatDeviceEventTimeRangeFormatsAllDaySameDayMultiDayLocalesAndInvalid() {
    val sameDayTimed = sampleEvent(startDate = "2024-01-15T10:00:00Z", endDate = "2024-01-15T11:00:00Z", allDay = false)
    assertEquals("10:00 AM - 11:00 AM", formatDeviceEventTimeRange(sameDayTimed, "en-US", TimeZone.UTC))
    assertEquals("10:00 - 11:00", formatDeviceEventTimeRange(sameDayTimed, "de-DE", TimeZone.UTC))

    val singleAllDay = sampleEvent(startDate = "2024-01-15T00:00:00Z", endDate = "2024-01-15T00:00:00Z", allDay = true)
    assertEquals("Mon, Jan 15", formatDeviceEventTimeRange(singleAllDay, "en-US", TimeZone.UTC))

    val multiAllDay = sampleEvent(startDate = "2024-01-15T00:00:00Z", endDate = "2024-01-17T00:00:00Z", allDay = true)
    assertEquals("Jan 15 - Jan 17", formatDeviceEventTimeRange(multiAllDay, "en-US", TimeZone.UTC))

    val multiTimed = sampleEvent(startDate = "2024-01-15T20:00:00Z", endDate = "2024-01-16T02:00:00Z", allDay = false)
    assertEquals("Jan 15, 8:00 PM - Jan 16, 2:00 AM", formatDeviceEventTimeRange(multiTimed, "en-US", TimeZone.UTC))

    val invalid = sampleEvent(startDate = "not-a-date", endDate = "2024-01-15T11:00:00Z")
    assertEquals("", formatDeviceEventTimeRange(invalid))
  }

  @Test
  fun parseQuickDeviceEventExtractsTitlesAndComputesNextHourRange() {
    val fixedNow = Instant.parse("2024-01-15T10:34:56.789Z")

    val simple = parseQuickDeviceEvent("Meeting", "cal-1", now = fixedNow, timeZone = TimeZone.UTC)
    assertNotNull(simple)
    assertEquals("Meeting", simple.title)
    assertEquals("cal-1", simple.calendarId)
    assertFalse(simple.allDay)
    assertEquals("2024-01-15T11:00:00Z", simple.startDate)
    assertEquals("2024-01-15T12:00:00Z", simple.endDate)
    assertEquals(
      3_600_000L,
      Instant.parse(simple.endDate).toEpochMilliseconds() - Instant.parse(simple.startDate).toEpochMilliseconds(),
    )

    assertEquals("Team standup", parseQuickDeviceEvent("Team standup at 9am", "cal-1", fixedNow)?.title)
    assertEquals("Lunch", parseQuickDeviceEvent("Lunch tomorrow", "cal-1", fixedNow)?.title)
    assertEquals("Conference", parseQuickDeviceEvent("Conference on Monday", "cal-1", fixedNow)?.title)
    assertEquals("Call", parseQuickDeviceEvent("Call today", "cal-1", fixedNow)?.title)

    assertNull(parseQuickDeviceEvent("at 3pm", "cal-1", fixedNow))
    assertNull(parseQuickDeviceEvent("   at 3pm", "cal-1", fixedNow))
    assertNull(parseQuickDeviceEvent("   ", "cal-1", fixedNow))
  }
}
