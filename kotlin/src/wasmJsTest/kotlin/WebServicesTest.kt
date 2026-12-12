@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.browser.window
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class WebServicesTest {
  @Test fun browserServicesReportActualCapabilitiesAndInitialReadings() =
    runTest {
      val first = WebNetwork.readings.first()
      assertEquals(window.navigator.onLine, first.connected)
      assertEquals(WebNetwork.status, first)
      val battery = WebBattery.open()
      if (battery != null) {
        val value = battery.readings.first()
        assertTrue(value.level in 0.0..1.0)
        assertEquals(battery.status, value)
      }
      assertEquals(hasNavigatorVibration(), WebHaptics.supported)
    }
}

@JsFun("() => typeof navigator.vibrate === 'function'")
private external fun hasNavigatorVibration(): Boolean
