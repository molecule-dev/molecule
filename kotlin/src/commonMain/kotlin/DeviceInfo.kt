package dev.molecule

data class BrowserInfo(
  val name: String,
  val version: String,
  val majorVersion: Int = version.substringBefore('.').toIntOrNull() ?: 0,
  val engine: String? = null,
  val engineVersion: String? = null,
)

data class OSInfo(
  val name: String,
  val version: String,
  val family: String,
)

enum class DeviceType { Mobile, Tablet, Desktop, Unknown }

data class DeviceInfo(
  val browser: BrowserInfo,
  val os: OSInfo,
  val isMobile: Boolean,
  val isTablet: Boolean,
  val hasTouch: Boolean,
  val userAgent: String,
  val vendor: String? = null,
  val model: String? = null,
) {
  val name get() = "${os.name} ${browser.name}"
  val isDesktop get() = !isMobile && !isTablet
  val type get() =
    when {
      isMobile -> DeviceType.Mobile
      isTablet -> DeviceType.Tablet
      else -> DeviceType.Desktop
    }
}

fun parseUserAgent(
  ua: String,
  hasTouch: Boolean = false,
): DeviceInfo {
  fun capture(pattern: String) =
    Regex(pattern, RegexOption.IGNORE_CASE)
      .find(ua)
      ?.groupValues
      ?.get(1)
      .orEmpty()
      .replace('_', '.')

  fun browser(
    name: String,
    prefix: String,
  ) = BrowserInfo(name, capture(prefix + "([0-9]+(?:[.][0-9]+)?)"))
  val browser =
    when {
      "Opera" in ua || "OPR" in ua -> browser("Opera", "(?:Opera|OPR)[/ ]")
      "Edg" in ua -> browser("Microsoft Edge", "(?:EdgiOS|Edg)/")
      ("Chrome" in ua && "Chromium" !in ua) || "CriOS/" in ua -> browser("Chrome", "(?:Chrome|CriOS)/")
      "Firefox" in ua || "FxiOS/" in ua -> browser("Firefox", "(?:Firefox|FxiOS)/")
      "Safari" in ua && "Chrome" !in ua -> browser("Safari", "Version/")
      "MSIE" in ua || "Trident" in ua -> browser("Internet Explorer", "(?:MSIE |rv:)")
      else -> BrowserInfo("Unknown", "")
    }
  val os =
    when {
      "Windows NT 10.0" in ua -> OSInfo("Windows 10/11", "", "Windows")
      "Windows NT 6.3" in ua -> OSInfo("Windows 8.1", "", "Windows")
      "Windows NT 6.2" in ua -> OSInfo("Windows 8", "", "Windows")
      "Windows NT 6.1" in ua -> OSInfo("Windows 7", "", "Windows")
      Regex("iPhone|iPad|iPod").containsMatchIn(ua) -> OSInfo("iOS", capture("OS ([0-9][0-9_]*)"), "iOS")
      "Mac OS X" in ua -> OSInfo("macOS", capture("Mac OS X ([0-9][0-9_]*)"), "macOS")
      "Android" in ua -> OSInfo("Android", capture("Android ([0-9]+(?:[.][0-9]+)?)"), "Android")
      "Linux" in ua -> OSInfo("Linux", "", "Linux")
      "CrOS" in ua -> OSInfo("Chrome OS", "", "Chrome OS")
      else -> OSInfo("Unknown", "", "Unknown")
    }
  val mobile = Regex("Mobile|Android|iPhone|iPod|BlackBerry|IEMobile|Opera Mini", RegexOption.IGNORE_CASE).containsMatchIn(ua)
  val tablet = Regex("iPad|Android(?!.*Mobile)|Tablet", RegexOption.IGNORE_CASE).containsMatchIn(ua)
  return DeviceInfo(browser, os, mobile, tablet, hasTouch, ua)
}

enum class ScreenOrientation { Portrait, Landscape }

data class ScreenInfo(
  val width: Int,
  val height: Int,
  val availableWidth: Int,
  val availableHeight: Int,
  val pixelRatio: Double,
  val colorDepth: Int,
  val orientation: ScreenOrientation,
  val isDarkMode: Boolean,
)

data class HardwareInfo(
  val cpuCores: Int,
  val memory: Double?,
  val maxTouchPoints: Int,
  val hasWebGL: Boolean,
  val webGLRenderer: String? = null,
)

enum class DeviceFeature {
  ServiceWorker,
  PushNotifications,
  WebShare,
  Geolocation,
  MediaDevices,
  Bluetooth,
  Nfc,
  Vibration,
  WebUSB,
  WebSerial,
  WebAuthn,
  IndexedDB,
  LocalStorage,
  WebSocket,
  Fullscreen,
  PictureInPicture,
  Crypto,
  Clipboard,
}

interface DeviceProvider {
  val device: DeviceInfo
  val screen: ScreenInfo
  val hardware: HardwareInfo
  val features: Set<DeviceFeature>
  val userAgent: String
  val platform: String
  val language: String
  val languages: List<String>
  val online: Boolean
  val standalone: Boolean

  fun supports(feature: DeviceFeature) = feature in features

  fun refresh()
}

val deviceKey = Key<DeviceProvider>("device")
