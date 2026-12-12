package dev.molecule
import kotlinx.datetime.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class MiniCalendarTest {
  @Test fun sundayFirstGridIncludesLeapDateAndBothAdjacentMonths() {
    val grid = miniCalendarDays(LocalDate(2024, 2, 29))
    assertEquals(42, grid.size)
    assertEquals("2024-01-28", grid.first().toString())
    assertEquals("2024-03-09", grid.last().toString())
    assertEquals("2024-02-29", grid[32].toString())
    assertEquals("S", calendarLabel(grid.first(), "en-US", true))
    assertEquals("February 2024", calendarLabel(grid[32], "en-US", false))
    assertTrue(calendarLabel(grid[32], "fr", false).startsWith("février"))
  }
}
