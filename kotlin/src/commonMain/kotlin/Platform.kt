package dev.molecule

enum class Platform { Web, Android, IOS, MacOS, Windows, Linux, Electron, OtherDesktop }

data class PlatformInfo(
  val platform: Platform,
  val isDevelopment: Boolean = false,
  val isProduction: Boolean = false,
  val userAgent: String? = null,
  val appVersion: String? = null,
) {
  val isWeb get() = platform == Platform.Web
  val isNative get() = !isWeb
  val isMobile get() = isPlatform(Platform.Android, Platform.IOS)
  val isDesktop get() = isNative && !isMobile

  fun isPlatform(vararg platforms: Platform) = platform in platforms

  fun <T> onPlatform(
    handlers: Map<Platform, () -> T>,
    default: () -> T,
  ): T = (handlers[platform] ?: default)()
}

val platformKey = Key<PlatformInfo>("platform")

fun desktopPlatform(osName: String) =
  when {
    osName.startsWith("mac", true) || osName.startsWith("darwin", true) -> Platform.MacOS
    osName.startsWith("windows", true) -> Platform.Windows
    osName.startsWith("linux", true) -> Platform.Linux
    else -> Platform.OtherDesktop
  }
