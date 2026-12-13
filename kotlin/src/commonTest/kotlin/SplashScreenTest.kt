package dev.molecule

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SplashScreenTest {
  private class FakeSplashScreenProvider : SplashScreenProvider {
    var visible = true
    var animating = false
    val showCalls = mutableListOf<SplashScreenShowOptions?>()
    val hideCalls = mutableListOf<SplashScreenHideOptions?>()
    val configs = mutableListOf<SplashScreenConfig>()

    override suspend fun show(options: SplashScreenShowOptions?) {
      showCalls.add(options)
      visible = true
    }

    override suspend fun hide(options: SplashScreenHideOptions?) {
      hideCalls.add(options)
      visible = false
    }

    override suspend fun getState(): SplashScreenState = SplashScreenState(visible, animating)

    override suspend fun isVisible(): Boolean = visible

    override suspend fun configure(config: SplashScreenConfig) {
      configs.add(config)
    }

    override suspend fun getCapabilities(): SplashScreenCapabilities =
      SplashScreenCapabilities(
        supported = true,
        spinnerSupported = true,
        configurable = true,
        dynamicBackground = false,
      )
  }

  @Test
  fun hideSplashWhenReadyOnlyHidesWhenConditionTrue() =
    runTest {
      val registry = Registry()
      val fake = FakeSplashScreenProvider()
      registry.bond(splashScreenKey, fake)
      val provider = registry.getProvider(splashScreenKey)

      hideSplashWhenReady(provider, { false }, SplashScreenHideOptions(fadeOutDuration = 200L))
      assertEquals(0, fake.hideCalls.size)
      assertTrue(provider.isVisible())

      hideSplashWhenReady(provider, { true }, SplashScreenHideOptions(fadeOutDuration = 200L))
      assertEquals(1, fake.hideCalls.size)
      assertEquals(200L, fake.hideCalls[0]?.fadeOutDuration)
      assertFalse(provider.isVisible())
    }

  @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
  @Test
  fun showSplashForMinDurationWaitsRemainingTimeAndAlwaysHidesInFinally() =
    runTest {
      val fake = FakeSplashScreenProvider()

      // Fast task waits remaining minDurationMs
      val result =
        showSplashForMinDuration(
          provider = fake,
          minDurationMs = 500L,
          options = SplashScreenHideOptions(fadeOutDuration = 150L),
          clock = { currentTime },
        ) {
          delay(100L)
          "loaded"
        }
      assertEquals("loaded", result)
      assertEquals(500L, currentTime)
      assertEquals(1, fake.hideCalls.size)
      assertEquals(150L, fake.hideCalls[0]?.fadeOutDuration)

      // Slow task hides immediately without extra delay
      val beforeSlow = currentTime
      showSplashForMinDuration(
        provider = fake,
        minDurationMs = 200L,
        clock = { currentTime },
      ) {
        delay(350L)
      }
      assertEquals(beforeSlow + 350L, currentTime)
      assertEquals(2, fake.hideCalls.size)

      // Failing task STILL hides in finally
      assertFailsWith<IllegalStateException> {
        showSplashForMinDuration(
          provider = fake,
          minDurationMs = 500L,
          clock = { currentTime },
        ) {
          throw IllegalStateException("boot failed")
        }
      }
      assertEquals(3, fake.hideCalls.size)
    }

  @Test
  fun splashControllerTracksTasksAutoHidesForceHidesAndResets() =
    runTest {
      val fake = FakeSplashScreenProvider()
      val controller = SplashController(fake)

      assertTrue(controller.isComplete)
      assertEquals(0, controller.pendingCount)

      controller.startTask("auth")
      controller.startTask("config")
      assertFalse(controller.isComplete)
      assertEquals(2, controller.pendingCount)

      controller.completeTask("auth")
      assertEquals(1, controller.pendingCount)
      assertEquals(0, fake.hideCalls.size)

      controller.completeTask("config", SplashScreenHideOptions(fadeOutDuration = 300L))
      assertEquals(0, controller.pendingCount)
      assertTrue(controller.isComplete)
      assertEquals(1, fake.hideCalls.size)
      assertEquals(300L, fake.hideCalls[0]?.fadeOutDuration)

      // Completing another unknown task after hide does not double-hide
      controller.completeTask("extra")
      assertEquals(1, fake.hideCalls.size)

      // Reset allows reuse, and forceHide clears pending tasks and hides immediately
      controller.reset()
      controller.startTask("slow-sync")
      assertEquals(1, controller.pendingCount)
      controller.forceHide(SplashScreenHideOptions(fadeOutDuration = 0L))
      assertEquals(0, controller.pendingCount)
      assertTrue(controller.isComplete)
      assertEquals(2, fake.hideCalls.size)
    }
}
