package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class TimeLabelsTest {
  @Test fun relativeLabelsRespectLocaleSignedRoundingAndUnitBoundaries() {
    assertEquals("yesterday", relativeTime(0.0, 86400000.0, "en-US"))
    assertEquals("mañana", relativeTime(86400000.0, 0.0, "es"))
    assertEquals("1m ago", relativeTime(0.0, 90000.0, "en", RelativeStyle.Compact))
    assertEquals("in 1mo", relativeTime(2592000000.0, 0.0, "en", RelativeStyle.Compact))
    assertEquals("now", relativeTime(100.0, 0.0, "en", RelativeStyle.Compact))
    assertEquals("", relativeTime(Double.NaN))
    assertTrue(relativeTime(180000.0, 0.0, "en", RelativeStyle.Narrow).contains("3"))
    assertTrue(relativeTime(180000.0, 0.0, "en", RelativeStyle.Short).contains("3"))
  }

  @Test fun countdownPreservesNegativeRemainderAndPadsSkippedUnits() {
    val state = countdown(86401000, 0)
    assertEquals("1d 0h 0m 1s", state.display(CountdownFormat.Compact))
    assertEquals("01:00:00:01", state.display(CountdownFormat.Colon))
    assertEquals("1 day 1 second", state.display(CountdownFormat.Long))
    val done = countdown(1, 2)
    assertEquals(-1L, done.remainingMs)
    assertTrue(done.expired)
    assertEquals("0s", done.display(CountdownFormat.Compact))
  }
}
