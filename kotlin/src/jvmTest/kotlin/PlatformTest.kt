package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PlatformTest {
  @Test fun hostIdentityIsIndependentOfTheBrowserUserAgent() {
    val browser = PlatformInfo(Platform.Web, userAgent = "Android")
    assertTrue(browser.isWeb)
    assertFalse(browser.isMobile)
    assertFalse(browser.isNative)
    val android = PlatformInfo(Platform.Android, isDevelopment = true, appVersion = "1.0")
    assertTrue(android.isMobile)
    assertTrue(android.isNative)
    assertFalse(android.isDesktop)
    val handlers = mapOf(Platform.Android to { "mobile" })
    assertEquals("mobile", android.onPlatform(handlers) { "other" })
    assertEquals("other", browser.onPlatform(handlers) { "other" })
  }

  @Test fun desktopHostsReportNativeAndSupportFallback() {
    for ((name, expected) in mapOf(
      "Mac OS X" to Platform.MacOS,
      "Darwin" to Platform.MacOS,
      "Windows 11" to Platform.Windows,
      "Linux" to Platform.Linux,
      "BSD" to Platform.OtherDesktop,
    )) {
      val host = PlatformInfo(desktopPlatform(name))
      assertTrue(host.isDesktop)
      assertTrue(host.isNative)
      assertTrue(host.isPlatform(expected))
    }
  }
}
