package dev.molecule

import kotlinx.datetime.LocalDate
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class GeographyTest {
  @Test
  fun mercatorRoundTripCrossesTheAntimeridianByTheShortestPath() {
    val camera = Viewport(GeoPoint(0.0, 179.0), 3.0)
    val point = GeoPoint(51.5, -179.0)
    val pixel = camera.project(point)
    assertTrue(pixel.x in 11f..12f)
    val restored = camera.unproject(pixel)
    assertTrue(abs(restored.latitude - point.latitude) < 0.00001)
    assertTrue(abs(restored.longitude - point.longitude) < 0.00001)
    assertFailsWith<IllegalArgumentException> { GeoPoint(92.0, 1.0) }
  }

  @Test
  fun calendarHandlesLeapDaysAndCustomStartOfWeek() {
    val leap = LocalDate(2024, 2, 29)
    val grid = monthGrid(leap, 7)
    assertEquals(35, grid.size)
    assertEquals(LocalDate(2024, 1, 28), grid.first())
    assertEquals(LocalDate(2024, 3, 2), grid.last())
    val event = CalendarEvent("1", "Two days", leap, LocalDate(2024, 3, 1))
    assertEquals(LocalDate(2024, 3, 2), event.shift(1).end)
    assertFailsWith<IllegalArgumentException> { monthGrid(leap, 0) }
  }
}
