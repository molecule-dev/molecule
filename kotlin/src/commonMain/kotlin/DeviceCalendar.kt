@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.datetime.LocalDate
import kotlinx.datetime.LocalDateTime
import kotlinx.datetime.TimeZone
import kotlinx.datetime.atStartOfDayIn
import kotlinx.datetime.isoDayNumber
import kotlinx.datetime.toLocalDateTime
import kotlin.math.roundToInt
import kotlin.time.Clock
import kotlin.time.Instant

enum class DeviceCalendarType(
  val wire: String,
) {
  Local("local"),
  Subscription("subscription"),
  Birthday("birthday"),
  Exchange("exchange"),
  Google("google"),
  Other("other"),
}

data class DeviceCalendar(
  val id: String,
  val title: String,
  val color: String? = null,
  val readOnly: Boolean,
  val type: DeviceCalendarType,
  val accountName: String? = null,
  val visible: Boolean,
)

enum class DeviceCalendarAttendeeStatus(
  val wire: String,
) {
  Pending("pending"),
  Accepted("accepted"),
  Declined("declined"),
  Tentative("tentative"),
}

data class DeviceCalendarEventAttendee(
  val email: String,
  val name: String? = null,
  val status: DeviceCalendarAttendeeStatus? = null,
  val isOrganizer: Boolean? = null,
  val isOptional: Boolean? = null,
)

enum class DeviceCalendarReminderMethod(
  val wire: String,
) {
  Alert("alert"),
  Email("email"),
  Sms("sms"),
}

data class DeviceCalendarEventReminder(
  val minutes: Int,
  val method: DeviceCalendarReminderMethod? = null,
)

enum class DeviceCalendarRecurrenceFrequency(
  val wire: String,
) {
  Daily("daily"),
  Weekly("weekly"),
  Monthly("monthly"),
  Yearly("yearly"),
}

data class DeviceCalendarRecurrenceRule(
  val frequency: DeviceCalendarRecurrenceFrequency,
  val interval: Int? = null,
  val endDate: String? = null,
  val count: Int? = null,
  val daysOfWeek: List<Int>? = null,
  val daysOfMonth: List<Int>? = null,
  val months: List<Int>? = null,
)

enum class DeviceCalendarEventStatus(
  val wire: String,
) {
  Confirmed("confirmed"),
  Tentative("tentative"),
  Cancelled("cancelled"),
}

enum class DeviceCalendarAvailability(
  val wire: String,
) {
  Busy("busy"),
  Free("free"),
  Tentative("tentative"),
}

data class DeviceCalendarEvent(
  val id: String,
  val calendarId: String,
  val title: String,
  val description: String? = null,
  val location: String? = null,
  val startDate: String,
  val endDate: String,
  val allDay: Boolean,
  val timezone: String? = null,
  val url: String? = null,
  val notes: String? = null,
  val attendees: List<DeviceCalendarEventAttendee>? = null,
  val reminders: List<DeviceCalendarEventReminder>? = null,
  val recurrence: DeviceCalendarRecurrenceRule? = null,
  val status: DeviceCalendarEventStatus? = null,
  val availability: DeviceCalendarAvailability? = null,
  val organizer: DeviceCalendarEventAttendee? = null,
)

data class DeviceCalendarEventInput(
  val id: String? = null,
  val calendarId: String,
  val title: String,
  val description: String? = null,
  val location: String? = null,
  val startDate: String,
  val endDate: String,
  val allDay: Boolean,
  val timezone: String? = null,
  val url: String? = null,
  val notes: String? = null,
  val attendees: List<DeviceCalendarEventAttendee>? = null,
  val reminders: List<DeviceCalendarEventReminder>? = null,
  val recurrence: DeviceCalendarRecurrenceRule? = null,
  val status: DeviceCalendarEventStatus? = null,
  val availability: DeviceCalendarAvailability? = null,
  val organizer: DeviceCalendarEventAttendee? = null,
)

data class DeviceCalendarEventPatch(
  val calendarId: String? = null,
  val title: String? = null,
  val description: String? = null,
  val location: String? = null,
  val startDate: String? = null,
  val endDate: String? = null,
  val allDay: Boolean? = null,
  val timezone: String? = null,
  val url: String? = null,
  val notes: String? = null,
  val attendees: List<DeviceCalendarEventAttendee>? = null,
  val reminders: List<DeviceCalendarEventReminder>? = null,
  val recurrence: DeviceCalendarRecurrenceRule? = null,
  val status: DeviceCalendarEventStatus? = null,
  val availability: DeviceCalendarAvailability? = null,
  val organizer: DeviceCalendarEventAttendee? = null,
)

data class DeviceCalendarEventQueryOptions(
  val calendarIds: List<String>? = null,
  val startDate: String? = null,
  val endDate: String? = null,
  val query: String? = null,
  val limit: Int? = null,
)

enum class CalendarPermissionStatus(
  val wire: String,
) {
  Granted("granted"),
  Denied("denied"),
  Limited("limited"),
  Prompt("prompt"),
  Unsupported("unsupported"),
}

data class DeviceCalendarCapabilities(
  val supported: Boolean,
  val canRead: Boolean,
  val canWrite: Boolean,
  val supportsReminders: Boolean,
  val supportsRecurrence: Boolean,
  val supportsAttendees: Boolean,
)

interface DeviceCalendarProvider {
  suspend fun getCalendars(): List<DeviceCalendar>

  suspend fun getEvents(options: DeviceCalendarEventQueryOptions? = null): List<DeviceCalendarEvent>

  suspend fun getEventById(
    eventId: String,
    calendarId: String,
  ): DeviceCalendarEvent?

  suspend fun createEvent(event: DeviceCalendarEventInput): DeviceCalendarEvent

  suspend fun updateEvent(
    eventId: String,
    event: DeviceCalendarEventPatch,
  ): DeviceCalendarEvent

  suspend fun deleteEvent(
    eventId: String,
    calendarId: String,
  )

  suspend fun openCalendar(date: Instant? = null)

  suspend fun openEvent(eventId: String)

  suspend fun getPermissionStatus(): CalendarPermissionStatus

  suspend fun requestPermission(): CalendarPermissionStatus

  suspend fun openSettings()

  suspend fun getCapabilities(): DeviceCalendarCapabilities
}

val deviceCalendarKey = Key<DeviceCalendarProvider>("device-calendar")

private val shortWeekdaysEn = listOf("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
private val shortMonthsEn = listOf("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
private val quickEventKeywordRegex = Regex("""(?:^|\s)(at|on|tomorrow|today)(?:\s|$)""", RegexOption.IGNORE_CASE)

private fun parseCalendarInstant(iso: String): Instant? =
  runCatching { Instant.parse(iso) }.getOrNull()
    ?: runCatching { LocalDate.parse(iso).atStartOfDayIn(TimeZone.UTC) }.getOrNull()

private fun uses12HourClock(locale: String): Boolean {
  val normalized = locale.trim().replace('_', '-').lowercase()
  return normalized == "en" ||
    normalized.startsWith("en-us") ||
    normalized.startsWith("en-ca") ||
    normalized.startsWith("en-au") ||
    normalized.startsWith("en-ph")
}

private fun formatClockTime(
  dt: LocalDateTime,
  use12Hour: Boolean,
): String {
  val minuteStr = dt.minute.toString().padStart(2, '0')
  if (!use12Hour) {
    return "${dt.hour.toString().padStart(2, '0')}:$minuteStr"
  }
  val hour12 =
    when {
      dt.hour == 0 -> 12
      dt.hour > 12 -> dt.hour - 12
      else -> dt.hour
    }
  val suffix = if (dt.hour >= 12) "PM" else "AM"
  return "$hour12:$minuteStr $suffix"
}

fun deviceEventsOverlap(
  event1: DeviceCalendarEvent,
  event2: DeviceCalendarEvent,
): Boolean {
  val start1 = parseCalendarInstant(event1.startDate)?.toEpochMilliseconds() ?: return false
  val end1 = parseCalendarInstant(event1.endDate)?.toEpochMilliseconds() ?: return false
  val start2 = parseCalendarInstant(event2.startDate)?.toEpochMilliseconds() ?: return false
  val end2 = parseCalendarInstant(event2.endDate)?.toEpochMilliseconds() ?: return false
  return start1 < end2 && end1 > start2
}

fun deviceEventDurationMinutes(event: DeviceCalendarEvent): Int {
  val start = parseCalendarInstant(event.startDate)?.toEpochMilliseconds() ?: return 0
  val end = parseCalendarInstant(event.endDate)?.toEpochMilliseconds() ?: return 0
  return ((end - start).toDouble() / 60_000.0).roundToInt()
}

fun formatDeviceEventTimeRange(
  event: DeviceCalendarEvent,
  locale: String = "en-US",
  timeZone: TimeZone = TimeZone.UTC,
): String {
  val start = parseCalendarInstant(event.startDate) ?: return ""
  val end = parseCalendarInstant(event.endDate) ?: return ""
  val startDt = start.toLocalDateTime(timeZone)
  val endDt = end.toLocalDateTime(timeZone)
  val sameDay = startDt.date == endDt.date

  if (event.allDay) {
    if (sameDay) {
      val weekday = shortWeekdaysEn[startDt.date.dayOfWeek.isoDayNumber - 1]
      val month = shortMonthsEn[startDt.date.month.ordinal]
      return "$weekday, $month ${startDt.date.day}"
    }
    val startMonth = shortMonthsEn[startDt.date.month.ordinal]
    val endMonth = shortMonthsEn[endDt.date.month.ordinal]
    return "$startMonth ${startDt.date.day} - $endMonth ${endDt.date.day}"
  }

  val use12Hour = uses12HourClock(locale)
  if (sameDay) {
    return "${formatClockTime(startDt, use12Hour)} - ${formatClockTime(endDt, use12Hour)}"
  }
  val startMonth = shortMonthsEn[startDt.date.month.ordinal]
  val endMonth = shortMonthsEn[endDt.date.month.ordinal]
  return "$startMonth ${startDt.date.day}, ${formatClockTime(
    startDt,
    use12Hour,
  )} - $endMonth ${endDt.date.day}, ${formatClockTime(endDt, use12Hour)}"
}

fun parseQuickDeviceEvent(
  text: String,
  calendarId: String,
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.UTC,
): DeviceCalendarEventInput? {
  val match = quickEventKeywordRegex.find(text)
  val title = if (match != null) text.substring(0, match.range.first).trim() else text.trim()
  if (title.isEmpty()) return null

  val ms = now.toEpochMilliseconds()
  val flooredSecMs = ms - ms.mod(1_000L)
  val dt = Instant.fromEpochMilliseconds(flooredSecMs).toLocalDateTime(timeZone)
  val startOfCurrentHourMs = flooredSecMs - dt.minute * 60_000L - dt.second * 1_000L
  val startInstant = Instant.fromEpochMilliseconds(startOfCurrentHourMs + 3_600_000L)
  val endInstant = Instant.fromEpochMilliseconds(startOfCurrentHourMs + 7_200_000L)

  return DeviceCalendarEventInput(
    calendarId = calendarId,
    title = title,
    startDate = startInstant.toString(),
    endDate = endInstant.toString(),
    allDay = false,
  )
}
