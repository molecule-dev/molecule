package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DeviceInfoTest {
  @Test fun iosBrowserTokensWinOverSafariAndMacCompatibilityMarkers() {
    for ((token, name, version) in listOf(
      Triple("CriOS/125.0.6422.80", "Chrome", "125.0"),
      Triple("FxiOS/126.0", "Firefox", "126.0"),
      Triple("EdgiOS/125.0.2535.67", "Microsoft Edge", "125.0"),
      Triple("Version/17.5", "Safari", "17.5"),
    )) {
      val device =
        parseUserAgent(
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 $token Mobile/15E148 Safari/604.1",
          true,
        )
      assertEquals(BrowserInfo(name, version), device.browser)
      assertEquals(OSInfo("iOS", "17.5", "iOS"), device.os)
      assertEquals("iOS $name", device.name)
      assertTrue(device.hasTouch)
      assertTrue(device.isMobile)
      assertEquals(DeviceType.Mobile, device.type)
    }
  }

  @Test fun operaEdgeAndroidTabletAndDesktopClassificationMatchUpstream() {
    val ua = "Mozilla/5.0 (Windows NT 10.0) Chrome/125.0 Safari/604.1"
    assertEquals("Opera", parseUserAgent("$ua OPR/119.0").browser.name)
    val edge = parseUserAgent("$ua Edg/125.2")
    assertEquals(125, edge.browser.majorVersion)
    assertTrue(edge.isDesktop)
    assertEquals("Windows 10/11", edge.os.name)
    val tablet = parseUserAgent("Linux; Android 14.2; Tablet Safari")
    assertTrue(tablet.isTablet)
    assertTrue(tablet.isMobile)
    assertEquals(DeviceType.Mobile, tablet.type)
    assertEquals("14.2", tablet.os.version)
    val ipad = parseUserAgent("iPad; CPU OS 16_1 like Mac OS X")
    assertEquals(DeviceType.Tablet, ipad.type)
    assertFalse(ipad.isDesktop)
    assertEquals("Unknown Unknown", parseUserAgent("").name)
  }
}
