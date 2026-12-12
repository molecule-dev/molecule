@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import kotlinx.datetime.LocalDate
import kotlinx.datetime.TimeZone
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant

class AgendaTest {
  private val day = LocalDate(2024, 3, 10)
  private val midnight = Instant.parse("2024-03-10T00:00:00Z")
  private val event = ScheduledEvent("a", "Meeting", midnight, midnight + 30.minutes)

  @Test fun viewNavigationHonorsWeekStartsAndExclusiveMidnightEnds() {
    val agenda = composeCalendar.create(CalendarOptions(listOf(event), TimeZone.UTC, day))
    assertTrue(agenda.on(LocalDate(2024, 3, 9)).isEmpty())
    assertEquals(listOf(event), agenda.on(day))
    agenda.switchView(CalendarView.Week)
    assertEquals(day, agenda.days().first())
    agenda.next()
    assertEquals(LocalDate(2024, 3, 17), agenda.date)
    agenda.switchView(CalendarView.Day)
    agenda.previous()
    assertEquals(listOf(LocalDate(2024, 3, 16)), agenda.days())
    agenda.switchView(CalendarView.Agenda)
    assertEquals(7, agenda.days().size)
    agenda.edit("a", 15.minutes)
    assertEquals(event, agenda.events.single())
    agenda.destroy()
    assertFailsWith<IllegalStateException> { agenda.add(event) }
  }

  @Test fun editsCarryOriginalValuesAndPreserveIdentity() {
    val changes = mutableListOf<CalendarChange>()
    val agenda =
      Agenda(
        CalendarOptions(emptyList(), TimeZone.UTC, day, CalendarView.Week, 1, editable = true, onDrop = {
          changes.add(it)
        }, onResize = { changes.add(it) }),
      )
    assertEquals(LocalDate(2024, 3, 4), agenda.days().first())
    agenda.add(event)
    assertFailsWith<IllegalArgumentException> { agenda.add(event) }
    agenda.edit("a", 15.minutes)
    agenda.edit("a", 30.minutes, true)
    agenda.edit("a", (-90).minutes, true)
    assertEquals(listOf(midnight, midnight + 15.minutes), changes.map { it.event.start })
    assertEquals(midnight + 75.minutes, agenda.events.single().end)
    agenda.remove("a")
    assertTrue(agenda.events.isEmpty())
  }
}
