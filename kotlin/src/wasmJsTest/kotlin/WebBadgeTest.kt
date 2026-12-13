@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals

class WebBadgeTest {
  @Test fun capabilityMatchesTheBrowserAndClearRemovesTheLocalCount() =
    runTest {
      val badge = browserBadge()
      assertEquals(supportsBadging(), badge.capabilities.supported)
      if (supportsBadging()) {
        try {
          badge.set(4)
          assertEquals(4, badge.count)
        } finally {
          badge.clear()
        }
        assertEquals(0, badge.count)
      } else {
        assertEquals(BadgePermission.Unsupported, badge.permission())
      }
    }
}

@JsFun("()=>['setAppBadge','clearAppBadge'].every(name=>typeof navigator[name]==='function')")
private external fun supportsBadging(): Boolean
