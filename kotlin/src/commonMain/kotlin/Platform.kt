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

fun detectPlatform(userAgent: String? = null): Platform {
  val ua = userAgent.orEmpty().lowercase()
  return when {
    "electron" in ua -> Platform.Electron
    "android" in ua -> Platform.Android
    "iphone" in ua || "ipad" in ua || "ipod" in ua -> Platform.IOS
    "mac os" in ua || "macintosh" in ua -> Platform.MacOS
    "windows" in ua -> Platform.Windows
    "linux" in ua -> Platform.Linux
    else -> Platform.Web
  }
}

data class PlatformEnvironment(
  val isDevelopment: Boolean = false,
  val isProduction: Boolean = false,
  val userAgent: String? = null,
  val appVersion: String? = null,
  val platformOverride: Platform? = null,
)

private var cachedPlatformInfo: PlatformInfo? = null

fun getPlatformInfo(env: PlatformEnvironment = PlatformEnvironment()): PlatformInfo =
  PlatformInfo(
    platform = env.platformOverride ?: detectPlatform(env.userAgent),
    isDevelopment = env.isDevelopment,
    isProduction = env.isProduction,
    userAgent = env.userAgent,
    appVersion = env.appVersion,
  )

fun platform(env: PlatformEnvironment = PlatformEnvironment()): PlatformInfo =
  cachedPlatformInfo ?: getPlatformInfo(env).also { cachedPlatformInfo = it }

fun resetPlatformCache() {
  cachedPlatformInfo = null
}

fun isPlatform(vararg platforms: Platform): Boolean = platform().isPlatform(*platforms)

fun <T> onPlatform(
  handlers: Map<Platform, () -> T>,
  default: () -> T,
): T = platform().onPlatform(handlers, default)

// --- Capacitor Startup Coordinator ---

data class CapacitorAppOptions(
  val initDevice: suspend () -> Unit = {},
  val initPush: (suspend () -> Unit)? = null,
  val getLaunchUrl: (suspend () -> String?)? = null,
  val subscribeUrlOpen: (((String) -> Unit) -> () -> Unit)? = null,
  val onDeepLink: ((String) -> Unit)? = null,
  val onReadyCallback: (() -> Unit)? = null,
  val onWarning: ((String, Throwable) -> Unit)? = null,
)

data class CapacitorAppState(
  val ready: Boolean = false,
  val deviceReady: Boolean = false,
  val pushReady: Boolean = false,
  val deepLinksReady: Boolean = false,
  val launchUrl: String? = null,
  val error: Throwable? = null,
)

class CapacitorApp(
  private val options: CapacitorAppOptions = CapacitorAppOptions(),
) {
  private var state = CapacitorAppState()
  private val stateListeners = mutableListOf<(CapacitorAppState) -> Unit>()
  private val readyListeners = mutableListOf<() -> Unit>()
  private var urlUnsub: (() -> Unit)? = null
  private var destroyed = false

  fun isReady(): Boolean = state.ready

  fun getState(): CapacitorAppState = state

  fun subscribe(listener: (CapacitorAppState) -> Unit): () -> Unit {
    stateListeners += listener
    return { stateListeners.remove(listener) }
  }

  fun onReady(listener: () -> Unit): () -> Unit {
    if (state.ready) {
      listener()
      return {}
    }
    readyListeners += listener
    return { readyListeners.remove(listener) }
  }

  suspend fun initialize(): CapacitorAppState {
    if (destroyed || state.ready) return state
    try {
      options.initDevice()
      update(state.copy(deviceReady = true))

      var pushOk = false
      if (options.initPush != null) {
        try {
          options.initPush.invoke()
          pushOk = true
        } catch (t: Throwable) {
          // Push initialization failure is best-effort and must NOT block readiness.
          options.onWarning?.invoke("push", t)
        }
      } else {
        pushOk = true
      }

      var launchUrl: String? = null
      if (options.subscribeUrlOpen != null) {
        urlUnsub =
          options.subscribeUrlOpen.invoke { url ->
            if (!destroyed) {
              options.onDeepLink?.invoke(url)
            }
          }
      }
      if (options.getLaunchUrl != null) {
        launchUrl = options.getLaunchUrl.invoke()
        if (launchUrl != null && !destroyed) {
          options.onDeepLink?.invoke(launchUrl)
        }
      }

      update(
        state.copy(
          ready = true,
          pushReady = pushOk,
          deepLinksReady = true,
          launchUrl = launchUrl,
        ),
      )
      options.onReadyCallback?.invoke()
      readyListeners.toList().forEach { it() }
      readyListeners.clear()
    } catch (t: Throwable) {
      update(state.copy(error = t))
    }
    return state
  }

  fun destroy() {
    destroyed = true
    urlUnsub?.invoke()
    urlUnsub = null
    stateListeners.clear()
    readyListeners.clear()
  }

  private fun update(next: CapacitorAppState) {
    state = next
    stateListeners.toList().forEach { it(next) }
  }
}

fun createCapacitorApp(options: CapacitorAppOptions = CapacitorAppOptions()): CapacitorApp = CapacitorApp(options)
