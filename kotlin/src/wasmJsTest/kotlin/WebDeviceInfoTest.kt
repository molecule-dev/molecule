@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.browser.window
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.test.assertTrue

class WebDeviceInfoTest {
  @Test fun browserDeviceUsesLiveScreenAndInvalidatesCapabilityAndHardwareCaches() {
    val registry = Registry()
    installBrowserServices(registry)
    try {
      val device = registry.getProvider(deviceKey)
      assertEquals(window.navigator.userAgent, device.device.userAgent)
      assertEquals(window.navigator.onLine, device.online)
      assertEquals(window.screen.width, device.screen.width)
      assertEquals(window.screen.height, device.screen.height)
      assertNotSame(device.screen, device.screen)
      assertTrue(device.hardware.cpuCores >= 1)
      assertEquals(window.navigator.language, device.language)
      assertTrue(device.languages.isNotEmpty())
      val features = device.features
      val hardware = device.hardware
      val parsed = device.device
      assertEquals(serviceWorkersAvailable(), device.supports(DeviceFeature.ServiceWorker))
      assertTrue(device.supports(DeviceFeature.WebSocket))
      assertSame(features, device.features)
      assertSame(hardware, device.hardware)
      device.refresh()
      assertNotSame(features, device.features)
      assertNotSame(hardware, device.hardware)
      assertNotSame(parsed, device.device)
      assertEquals(features, device.features)
    } finally {
      registry.getProvider(lifecycleKey).close()
    }
  }
}

@JsFun("()=> 'serviceWorker' in navigator")
private external fun serviceWorkersAvailable(): Boolean
