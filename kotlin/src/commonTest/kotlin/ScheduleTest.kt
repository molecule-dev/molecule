package dev.molecule
import kotlinx.datetime.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class ScheduleTest {
  @Test fun laneGroupsReuseFreeLanesAndPreserveInputOrderAcrossWeekdays() {
    fun event(
      name: String,
      start: Int,
      end: Int,
      day: Int = 1,
    ) = ScheduleEvent(name, day, start, end, name)
    val events =
      listOf(
        event("later", 630, 700),
        event("first", 540, 600),
        event("overlap", 570, 660),
        event("adjacent", 700, 750),
        event("other", 560, 650, 2),
      )
    val placed = assignLanes(events)
    assertEquals(events, placed.map { it.event })
    assertEquals(listOf(0, 0, 1, 0, 0), placed.map { it.lane })
    assertEquals(listOf(2, 2, 2, 1, 1), placed.map { it.lanes })
    assertEquals("09:05", clockLabel(545))
    assertEquals("24:00", clockLabel(1440))
    assertEquals("Mon", shortWeekday(LocalDate(1970, 1, 5), "en-US"))
    assertEquals("lun.", shortWeekday(LocalDate(1970, 1, 5), "fr"))
    assertFailsWith<IllegalArgumentException> { event("invalid", 0, 1450) }
  }

  @Test fun fractionalHoursCarryIntoNoonAndShortEventsAreBounded() {
    assertEquals("12 AM", dayHourLabel(0.0))
    assertEquals("9:30 AM", dayHourLabel(9.5))
    assertEquals("12 PM", dayHourLabel(11.999))
    assertEquals("1:15 PM", dayHourLabel(13.25))
    assertEquals("", dayHourLabel(Double.NaN))
    assertEquals(585, DayEvent("a", "A", 9.5, 9.55).asSchedule().end)
    assertEquals(1440, DayEvent("a", "A", 23.9, 25.0).asSchedule().end)
  }
}
