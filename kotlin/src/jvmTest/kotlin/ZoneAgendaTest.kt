@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import kotlinx.datetime.LocalDate
import kotlinx.datetime.TimeZone
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Instant

class ZoneAgendaTest {
  @Test fun springForwardDayHasAnExclusiveEndAfterTwentyThreeHours() {
    val day = LocalDate(2024, 3, 10)
    val meeting = ScheduledEvent("a", "Shift", Instant.parse("2024-03-10T05:00:00Z"), Instant.parse("2024-03-11T04:00:00Z"))
    val agenda = Agenda(CalendarOptions(listOf(meeting), TimeZone.of("America/New_York"), day))
    assertEquals(listOf(meeting), agenda.on(day))
    assertTrue(agenda.on(LocalDate(2024, 3, 11)).isEmpty())
  }
}
