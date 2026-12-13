package dev.molecule
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AppBadgeTest {
  @Test fun failedAndConcurrentWritesNeverLoseTheLastAcknowledgedBadge() =
    runTest {
      var shouldFail = false
      val registry = Registry()
      registry.bond(
        badgeKey,
        AppBadge(BadgeCapabilities(true, false, maxCount = 8)) {
          delay(5)
          if (shouldFail)error("OS declined")
        },
      )
      val badge = registry.getProvider(badgeKey)
      assertEquals(listOf(1, 2, 3), List(3) { async { badge.increment() } }.awaitAll())
      assertEquals(8, badge.increment(Int.MAX_VALUE))
      assertEquals(0, badge.decrement(10))
      badge.set(4)
      shouldFail = true
      assertFailsWith<IllegalStateException> { badge.clear() }
      assertEquals(BadgeState(4, true, true), badge.state())
    }

  @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
  @Test
  fun permissionPromptDenialUnsupportedAndPollingCleanup() =
    runTest {
      val writes = mutableListOf<Int>()
      var permission = BadgePermission.Denied
      val badge =
        AppBadge(BadgeCapabilities(true, true), { permission }, {
          permission = BadgePermission.Granted
          permission
        }) { writes.add(it) }
      assertFalse(badge.setWithPermission(3))
      permission = BadgePermission.Prompt
      assertTrue(badge.setWithPermission(2))
      val unsupported = AppBadge(BadgeCapabilities(false, false)) { error("not available") }
      assertEquals(BadgePermission.Unsupported, unsupported.permission())
      assertFalse(unsupported.setWithPermission(1))
      var attempts = 0
      val job = badge.syncBadge(backgroundScope, 50) { if (attempts++ == 0)error("retry") else 9 }
      runCurrent()
      advanceTimeBy(51)
      job.cancel()
      advanceTimeBy(150)
      assertEquals(2, attempts)
      assertEquals(listOf(2, 9), writes)
    }
}
