package dev.molecule
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ScreenOrientationTest {
  @Test
  fun anglesRoundTripForBothNaturalAxesAndNegativeRotations() {
    for (portrait in listOf(true, false)) {
      for (angle in -720..720 step 90) {
        val type = ScreenLock.fromAngle(angle, portrait)
        assertEquals(angle.mod(360), type.angle(portrait))
        assertEquals(type.isPortrait, ScreenLock.Portrait.matches(type))
        assertEquals(type.isLandscape, ScreenLock.Landscape.matches(type))
        assertTrue(ScreenLock.Any.matches(type))
        assertTrue(ScreenLock.Natural.matches(type))
      }
    }
    assertEquals("portrait-secondary", ScreenLock.fromAngle(-90, false).wire)
    assertEquals(ScreenLock.PortraitPrimary, ScreenLock.fromAngle(55))
  }

  @Test
  fun nestedLocksRestoreAfterFailureAndChangesDetach() =
    runTest {
      val screen =
        object : ObservableOrientation() {
          var degrees = 0
          var callback: (() -> Unit)? = null
          override val position get() = ScreenPosition(ScreenLock.fromAngle(degrees), degrees, requested)
          override val dimensions = ScreenSize(390, 900, 2.0)
          override val capabilities = OrientationSupport(true, ScreenLock.entries.toSet(), true)

          override fun observe(changed: () -> Unit): () -> Unit {
            callback = changed
            return { callback = null }
          }

          override suspend fun lock(type: ScreenLock) {
            requested = type
          }

          override suspend fun unlock() {
            requested = null
          }
        }
      val observed = mutableListOf<Pair<Int, Int>>()
      val detach = screen.onChange { before, after -> observed.add(before.angle to after.angle) }
      screen.withOrientation(ScreenLock.Portrait) {
        assertFailsWith<IllegalStateException> {
          screen.withOrientation(ScreenLock.Landscape) {
            assertEquals(ScreenLock.Landscape, screen.position.lockType)
            screen.degrees = 90
            screen.callback?.invoke()
            screen.callback?.invoke()
            error("cancel operation")
          }
        }
        assertEquals(ScreenLock.Portrait, screen.position.lockType)
      }
      assertFalse(screen.position.isLocked)
      detach()
      detach()
      screen.degrees = 180
      screen.callback?.invoke()
      assertEquals(listOf(0 to 90), observed)
      assertEquals(null, screen.callback)
    }
}
