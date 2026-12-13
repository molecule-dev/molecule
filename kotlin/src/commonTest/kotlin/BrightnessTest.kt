package dev.molecule
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class BrightnessTest {
  @Test fun controllerRestoresAutomaticModeAndSupersedesRunningRamps() =
    runTest {
      var state = BrightnessState(0.5f, true, 0.5f, false)
      val provider =
        object : BrightnessProvider {
          override val capabilities = BrightnessCapabilities(true, true, true, true)

          override suspend fun getState() = state

          override suspend fun setBrightness(
            value: Float,
            options: BrightnessOptions,
          ) {
            state = state.copy(brightness = value, isAuto = false)
          }

          override suspend fun setAutoBrightness(enabled: Boolean) {
            state = state.copy(isAuto = enabled, brightness = state.systemBrightness!!)
          }

          override suspend fun setKeepScreenOn(keepOn: Boolean) {
            state = state.copy(keepScreenOn = keepOn)
          }

          override suspend fun reset() {
            state = BrightnessState(0.5f, true, 0.5f, false)
          }
        }
      val registry = Registry()
      registry.bond(brightnessKey, provider)
      val screen = registry.getProvider(brightnessKey)
      assertFailsWith<IllegalStateException> {
        screen.withBrightness(0.8f) {
          assertEquals(80, brightnessPercentage(screen.getBrightness()))
          error("failed")
        }
      }
      assertTrue(screen.isAutoBrightness())
      screen.setKeepScreenOn(true)
      val control = BrightnessController(screen)
      val first = launch { control.animateTo(1f, 64) }
      delay(17)
      assertTrue(control.isAnimating)
      assertEquals(0.7890625f, screen.getBrightness())
      control.animateTo(-1f, 0)
      first.join()
      assertFalse(control.isAnimating)
      assertEquals(0f, screen.getBrightness())
      screen.increase(brightnessFromPercentage(70))
      screen.decrease(0.2f)
      assertEquals(0.5f, screen.getBrightness())
      assertTrue(screen.isKeepScreenOn())
      screen.reset()
      assertFalse(screen.isKeepScreenOn())
    }
}
