package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class HapticTimingTest {
  @Test fun mergesConsecutivePulsesAndRespectsLeadingPauses() {
    val pattern =
      listOf(
        Haptic.Pause(50),
        Haptic.Impact(durationMillis = 25),
        Haptic.Impact(durationMillis = 30),
        Haptic.Pause(0),
        Haptic.Pause(50),
        Haptic.Pause(75),
        Haptic.Impact(durationMillis = 25),
      )
    assertEquals(listOf(0L, 50L, 55L, 125L, 25L), vibrationTimings(pattern))
    assertFailsWith<IllegalArgumentException> { vibrationTimings(listOf(Haptic.Pause(-1))) }
    assertFailsWith<IllegalArgumentException> { vibrationTimings(listOf(Haptic.Impact(durationMillis = Long.MAX_VALUE), Haptic.Impact())) }
  }
}
