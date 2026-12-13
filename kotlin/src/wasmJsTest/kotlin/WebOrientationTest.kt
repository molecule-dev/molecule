@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

import kotlinx.browser.window
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@JsFun("()=>screen.orientation.type")
private external fun currentType(): String

@JsFun("()=>screen.orientation.angle")
private external fun currentAngle(): Int

class WebOrientationTest {
  @Test
  fun reportsBrowserScreenAndReadsOrientationWithoutALock() {
    val provider = WebOrientation()
    assertEquals(window.devicePixelRatio, provider.dimensions.pixelRatio)
    assertTrue(provider.dimensions.width > 0 && provider.dimensions.height > 0)
    assertEquals(currentType(), provider.position.type.wire)
    assertEquals(currentAngle(), provider.position.angle)
    assertEquals(null, provider.position.lockType)
    assertTrue(provider.capabilities.detectsChanges)
  }
}
