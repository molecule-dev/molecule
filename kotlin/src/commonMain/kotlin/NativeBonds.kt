@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeout
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.floor
import kotlin.time.Clock

enum class NativePlatform(
  val wire: String,
) {
  Ios("ios"),
  Android("android"),
  Web("web"),
}

fun interface CapacitorListenerHandle {
  fun remove()
}

fun interface ConnectivityProbe {
  suspend fun checkHead(
    url: String,
    timeoutMs: Long,
  ): Int
}

// ============================================================================
// 1. @molecule/app-badge-capacitor
// ============================================================================

interface CapacitorBadgePlugin {
  suspend fun get(): Int

  suspend fun set(count: Int)

  suspend fun increase()

  suspend fun decrease()

  suspend fun clear()

  suspend fun isSupported(): Boolean

  suspend fun checkPermissions(): String

  suspend fun requestPermissions(): String
}

interface CapacitorWebBadger {
  suspend fun setAppBadge(count: Int)

  suspend fun clearAppBadge()
}

data class CapacitorBadgeConfig(
  val plugin: CapacitorBadgePlugin? = null,
  val webBadger: CapacitorWebBadger? = null,
)

fun mapCapacitorBadgePermission(status: String): BadgePermission =
  when (status) {
    "granted" -> BadgePermission.Granted
    "denied" -> BadgePermission.Denied
    "prompt", "prompt-with-rationale" -> BadgePermission.Prompt
    else -> BadgePermission.Unsupported
  }

class CapacitorBadgeProvider(
  private val config: CapacitorBadgeConfig = CapacitorBadgeConfig(),
) : BadgeProvider {
  private var cachedCount: Int = 0
  private var lastSupported: Boolean = config.plugin != null || config.webBadger != null

  override val capabilities: BadgeCapabilities
    get() =
      BadgeCapabilities(
        supported = lastSupported,
        requiresPermission = config.plugin != null,
        supportsText = false,
        canClear = lastSupported,
      )

  override val count: Int
    get() = cachedCount

  suspend fun setDouble(value: Double) {
    val normalized = floor(value).toInt().coerceAtLeast(0)
    set(normalized)
  }

  override suspend fun set(count: Int) {
    val normalized = count.coerceAtLeast(0)
    cachedCount = normalized
    val plugin = config.plugin
    if (plugin != null) {
      if (normalized == 0) {
        plugin.clear()
      } else {
        plugin.set(normalized)
      }
      return
    }
    val webBadger = config.webBadger
    if (webBadger != null) {
      if (normalized == 0) {
        webBadger.clearAppBadge()
      } else {
        webBadger.setAppBadge(normalized)
      }
    }
  }

  suspend fun fetchCount(): Int {
    val plugin = config.plugin
    if (plugin != null) {
      val value = plugin.get()
      cachedCount = value
      return value
    }
    return cachedCount
  }

  override suspend fun clear() {
    cachedCount = 0
    val plugin = config.plugin
    if (plugin != null) {
      plugin.clear()
      return
    }
    config.webBadger?.clearAppBadge()
  }

  override suspend fun increment(amount: Int): Int {
    val plugin = config.plugin
    if (plugin != null && amount == 1) {
      plugin.increase()
      val updated = plugin.get()
      cachedCount = updated
      return updated
    }
    val current = fetchCount()
    val next = (current + amount).coerceAtLeast(0)
    set(next)
    return next
  }

  override suspend fun decrement(amount: Int): Int {
    val plugin = config.plugin
    if (plugin != null && amount == 1) {
      val current = fetchCount()
      if (current <= 1) {
        plugin.clear()
        cachedCount = 0
        return 0
      }
      plugin.decrease()
      val updated = plugin.get()
      cachedCount = updated
      return updated
    }
    val current = fetchCount()
    val next = (current - amount).coerceAtLeast(0)
    set(next)
    return next
  }

  suspend fun checkSupported(): Boolean {
    val plugin = config.plugin
    val supported =
      if (plugin != null) {
        plugin.isSupported()
      } else {
        config.webBadger != null
      }
    lastSupported = supported
    return supported
  }

  override suspend fun permission(): BadgePermission {
    val plugin = config.plugin
    if (plugin != null) {
      return mapCapacitorBadgePermission(plugin.checkPermissions())
    }
    return if (checkSupported()) BadgePermission.Granted else BadgePermission.Unsupported
  }

  override suspend fun requestPermission(): BadgePermission {
    val plugin = config.plugin
    if (plugin != null) {
      return mapCapacitorBadgePermission(plugin.requestPermissions())
    }
    return if (checkSupported()) BadgePermission.Granted else BadgePermission.Unsupported
  }

  override suspend fun state(): BadgeState {
    val currentCount = fetchCount()
    val supported = checkSupported()
    val perm = permission()
    return BadgeState(
      count = currentCount,
      supported = supported,
      permissionGranted = perm == BadgePermission.Granted,
    )
  }

  suspend fun queryCapabilities(): BadgeCapabilities {
    val supported = checkSupported()
    return BadgeCapabilities(
      supported = supported,
      requiresPermission = config.plugin != null,
      supportsText = false,
      canClear = supported,
    )
  }
}

// ============================================================================
// 2. @molecule/app-clipboard-react-native & 3. @molecule/app-clipboard-web
// ============================================================================

data class BondClipboardContent(
  val text: String? = null,
  val html: String? = null,
  val image: String? = null,
)

data class BondClipboardCapabilities(
  val supported: Boolean,
  val canRead: Boolean,
  val canWrite: Boolean,
  val canReadImage: Boolean,
  val canWriteImage: Boolean,
  val canReadHtml: Boolean,
)

data class BondClipboardChangeEvent(
  val hasContent: Boolean,
  val types: List<String>,
)

interface ReactNativeClipboardDriver {
  fun setString(text: String)

  suspend fun getString(): String

  suspend fun hasString(): Boolean

  val setImage: ((String) -> Unit)?
    get() = null

  val getImage: (suspend () -> String?)?
    get() = null

  val hasImage: (suspend () -> Boolean)?
    get() = null
}

data class ReactNativeClipboardConfig(
  val pollForChanges: Boolean = false,
  val pollIntervalMs: Long = 1000L,
)

class ReactNativeClipboardProvider(
  private val driver: ReactNativeClipboardDriver,
  private val config: ReactNativeClipboardConfig = ReactNativeClipboardConfig(),
) : Clipboard {
  override suspend fun write(value: String) {
    driver.setString(value)
  }

  override suspend fun read(): String = driver.getString()

  suspend fun writeContent(content: BondClipboardContent) {
    when {
      content.text != null -> driver.setString(content.text)
      content.html != null -> driver.setString(content.html)
      content.image != null -> driver.setImage?.invoke(content.image)
    }
  }

  suspend fun writeHtmlContent(
    html: String,
    fallbackText: String? = null,
  ) {
    // React Native clipboard does not natively support HTML; writes raw HTML string.
    if (fallbackText != null) {
      // Intentionally ignored to match @molecule/app-clipboard-react-native behavior.
    }
    driver.setString(html)
  }

  suspend fun writeImageData(image: String) {
    driver.setImage?.invoke(image)
  }

  suspend fun readContent(): BondClipboardContent = BondClipboardContent(text = driver.getString())

  suspend fun readHtmlContent(): String? = null

  suspend fun readImageData(): String? = driver.getImage?.invoke()

  suspend fun clearClipboard() {
    driver.setString("")
  }

  suspend fun hasClipboardContent(): Boolean = driver.hasString()

  suspend fun availableClipboardTypes(): List<String> {
    val types = mutableListOf<String>()
    if (driver.hasString()) {
      types.add("text/plain")
    }
    val hasImg = driver.hasImage?.invoke() == true
    if (hasImg) {
      types.add("image/png")
    }
    return types
  }

  fun queryCapabilities(): BondClipboardCapabilities =
    BondClipboardCapabilities(
      supported = true,
      canRead = true,
      canWrite = true,
      canReadImage = driver.getImage != null,
      canWriteImage = driver.setImage != null,
      canReadHtml = false,
    )

  fun watchChanges(
    scope: CoroutineScope,
    callback: (BondClipboardChangeEvent) -> Unit,
  ): () -> Unit {
    if (!config.pollForChanges) {
      return {}
    }
    var lastContent = ""
    val job =
      scope.launch {
        while (isActive) {
          delay(config.pollIntervalMs)
          try {
            val currentContent = driver.getString()
            if (currentContent != lastContent) {
              lastContent = currentContent
              val types = if (currentContent.isNotEmpty()) listOf("text/plain") else emptyList()
              callback(BondClipboardChangeEvent(hasContent = currentContent.isNotEmpty(), types = types))
            }
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (_: Exception) {
            // Keep polling on transient clipboard read errors.
          }
        }
      }
    return { job.cancel() }
  }
}

data class WebClipboardItem(
  val parts: Map<String, String>,
)

data class WebClipboardDriver(
  val writeText: (suspend (String) -> Unit)? = null,
  val readText: (suspend () -> String)? = null,
  val writeItems: (suspend (List<WebClipboardItem>) -> Unit)? = null,
  val readItems: (suspend () -> List<WebClipboardItem>)? = null,
  val supportsClipboardItem: Boolean = false,
  val legacyExecCommandCopy: ((String) -> Boolean)? = null,
)

data class WebClipboardConfig(
  val legacyCopyFallback: Boolean = true,
)

private val htmlTagRegex = Regex("<[^>]+>")

class WebClipboardBondProvider(
  private val driver: WebClipboardDriver,
  private val config: WebClipboardConfig = WebClipboardConfig(),
) : Clipboard {
  override suspend fun write(value: String) {
    val asyncWrite = driver.writeText
    if (asyncWrite != null) {
      try {
        asyncWrite(value)
        return
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Exception) {
        if (!config.legacyCopyFallback) throw error
      }
    }
    if (config.legacyCopyFallback && driver.legacyExecCommandCopy?.invoke(value) == true) {
      return
    }
    throw IllegalStateException("@molecule/app-clipboard-web: the clipboard is not available here")
  }

  override suspend fun read(): String {
    val asyncRead =
      driver.readText
        ?: throw IllegalStateException("@molecule/app-clipboard-web: reading the clipboard is not available here")
    return asyncRead()
  }

  private suspend fun readRawItems(): List<WebClipboardItem> {
    val reader = driver.readItems
    if (reader == null || !driver.supportsClipboardItem) return emptyList()
    return reader()
  }

  private fun imageMimeType(dataUrl: String): String {
    if (dataUrl.startsWith("data:")) {
      val header = dataUrl.substringAfter("data:").substringBefore(';')
      if (header.isNotEmpty()) return header
    }
    return "image/png"
  }

  suspend fun writeContent(content: BondClipboardContent) {
    val parts = linkedMapOf<String, String>()
    if (!content.html.isNullOrEmpty()) {
      parts["text/html"] = content.html
    }
    if (!content.image.isNullOrEmpty()) {
      parts[imageMimeType(content.image)] = content.image
    }
    if (!content.text.isNullOrEmpty() || (!content.html.isNullOrEmpty() && "text/plain" !in parts)) {
      parts["text/plain"] = content.text ?: ""
    }
    val rich = parts.keys.any { key -> key != "text/plain" }
    val itemWriter = driver.writeItems
    if (rich && itemWriter != null && driver.supportsClipboardItem) {
      itemWriter(listOf(WebClipboardItem(parts)))
      return
    }
    write(content.text ?: "")
  }

  suspend fun writeHtmlContent(
    html: String,
    fallbackText: String? = null,
  ) {
    val plain = fallbackText ?: html.replace(htmlTagRegex, "")
    writeContent(BondClipboardContent(text = plain, html = html))
  }

  suspend fun writeImageData(image: String) {
    writeContent(BondClipboardContent(image = image))
  }

  suspend fun readContent(preferredTypes: List<String>? = null): BondClipboardContent {
    var text: String? = null
    var html: String? = null
    var image: String? = null

    for (item in readRawItems()) {
      for ((type, payload) in item.parts) {
        if (preferredTypes != null && type !in preferredTypes) continue
        when {
          type == "text/plain" && text == null -> text = payload
          type == "text/html" && html == null -> html = payload
          type.startsWith("image/") && image == null -> image = payload
        }
      }
    }

    if (text == null && html == null && image == null) {
      try {
        text = read()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        // Nothing readable; return empty content.
      }
    }

    return BondClipboardContent(text = text, html = html, image = image)
  }

  suspend fun readHtmlContent(): String? = readContent(listOf("text/html")).html

  suspend fun readImageData(): String? = readContent(listOf("image/png", "image/jpeg")).image

  suspend fun clearClipboard() {
    write("")
  }

  suspend fun hasClipboardContent(): Boolean {
    val content = readContent(preferredTypes = null)
    return !content.text.isNullOrEmpty() || !content.html.isNullOrEmpty() || !content.image.isNullOrEmpty()
  }

  suspend fun availableClipboardTypes(): List<String> {
    val types = linkedSetOf<String>()
    for (item in readRawItems()) {
      types.addAll(item.parts.keys)
    }
    if (types.isEmpty() && driver.readText != null) {
      types.add("text/plain")
    }
    return types.toList()
  }

  fun queryCapabilities(): BondClipboardCapabilities {
    val canWrite = driver.writeText != null || (config.legacyCopyFallback && driver.legacyExecCommandCopy != null)
    val richItems = driver.supportsClipboardItem
    return BondClipboardCapabilities(
      supported = canWrite,
      canRead = driver.readText != null,
      canWrite = canWrite,
      canReadImage = driver.readItems != null && richItems,
      canWriteImage = driver.writeItems != null && richItems,
      canReadHtml = driver.readItems != null && richItems,
    )
  }
}

// ============================================================================
// 4. @molecule/app-haptics-capacitor
// ============================================================================

interface CapacitorHapticsPlugin {
  fun impact(style: String)

  fun notification(type: String)

  fun vibrate(duration: Long)

  fun selectionStart()

  fun selectionChanged()

  fun selectionEnd()
}

fun interface CapacitorWebVibrateDriver {
  fun vibrate(pattern: List<Long>)
}

data class CapacitorHapticsConfig(
  val plugin: CapacitorHapticsPlugin? = null,
  val webVibrate: CapacitorWebVibrateDriver? = null,
)

data class CapacitorHapticsCapabilities(
  val supported: Boolean,
  val impactFeedback: Boolean,
  val notificationFeedback: Boolean,
  val selectionFeedback: Boolean,
  val customPatterns: Boolean,
)

fun toCapacitorImpactStyle(style: ImpactStyle): String =
  when (style) {
    ImpactStyle.Light, ImpactStyle.Soft -> "LIGHT"
    ImpactStyle.Heavy, ImpactStyle.Rigid -> "HEAVY"
    ImpactStyle.Medium -> "MEDIUM"
  }

fun toCapacitorNotificationType(type: Feedback): String =
  when (type) {
    Feedback.Warning -> "WARNING"
    Feedback.Error -> "ERROR"
    Feedback.Success -> "SUCCESS"
  }

class CapacitorHapticsProvider(
  private val config: CapacitorHapticsConfig = CapacitorHapticsConfig(),
  private val scope: CoroutineScope? = null,
) : HapticsProvider {
  override val supported: Boolean
    get() = config.plugin != null || config.webVibrate != null

  override fun impact(style: ImpactStyle) {
    val plugin = config.plugin
    if (plugin != null) {
      plugin.impact(toCapacitorImpactStyle(style))
      return
    }
    val duration =
      when (style) {
        ImpactStyle.Heavy, ImpactStyle.Rigid -> 35L
        ImpactStyle.Light, ImpactStyle.Soft -> 10L
        ImpactStyle.Medium -> 20L
      }
    config.webVibrate?.vibrate(listOf(duration))
  }

  override fun notification(type: Feedback) {
    val plugin = config.plugin
    if (plugin != null) {
      plugin.notification(toCapacitorNotificationType(type))
      return
    }
    val pattern = if (type == Feedback.Error) listOf(40L, 30L, 40L) else listOf(25L)
    config.webVibrate?.vibrate(pattern)
  }

  override fun selection() {
    val plugin = config.plugin
    if (plugin != null) {
      plugin.selectionStart()
      plugin.selectionChanged()
      plugin.selectionEnd()
      return
    }
    config.webVibrate?.vibrate(listOf(8L))
  }

  override fun vibrate(durationMillis: Long) {
    val plugin = config.plugin
    if (plugin != null) {
      plugin.vibrate(durationMillis)
      return
    }
    config.webVibrate?.vibrate(listOf(durationMillis))
  }

  suspend fun playPatternAsync(pattern: List<Haptic>) {
    for (step in pattern) {
      when (step) {
        is Haptic.Pause -> delay(step.durationMillis.coerceAtLeast(0L))
        is Haptic.Impact -> impact(step.style)
      }
    }
  }

  override fun playPattern(pattern: List<Haptic>) {
    val activeScope = scope
    if (activeScope != null) {
      activeScope.launch { playPatternAsync(pattern) }
      return
    }
    if (config.plugin != null) {
      for (step in pattern) {
        if (step is Haptic.Impact) {
          impact(step.style)
        }
      }
    } else {
      val timings = vibrationTimings(pattern)
      if (timings.isNotEmpty()) {
        config.webVibrate?.vibrate(timings)
      }
    }
  }

  fun queryCapabilities(): CapacitorHapticsCapabilities {
    val available = supported
    return CapacitorHapticsCapabilities(
      supported = available,
      impactFeedback = available,
      notificationFeedback = available,
      selectionFeedback = available,
      customPatterns = available,
    )
  }
}

// ============================================================================
// 5. @molecule/app-keyboard-capacitor
// ============================================================================

interface CapacitorKeyboardPlugin {
  suspend fun show()

  suspend fun hide()

  suspend fun setAccessoryBarVisible(isVisible: Boolean)

  suspend fun setScroll(isDisabled: Boolean)

  suspend fun setStyle(style: String)

  suspend fun setResizeMode(mode: String)

  fun addWillShowListener(listener: (Int) -> Unit): CapacitorListenerHandle

  fun addWillHideListener(listener: () -> Unit): CapacitorListenerHandle
}

data class CapacitorKeyboardConfig(
  val platform: NativePlatform = NativePlatform.Web,
  val plugin: CapacitorKeyboardPlugin? = null,
  val screenHeightProvider: () -> Int = { 0 },
)

fun toCapacitorKeyboardStyle(style: KeyboardStyle): String =
  when (style) {
    KeyboardStyle.Dark -> "DARK"
    KeyboardStyle.Light -> "LIGHT"
    KeyboardStyle.Default -> "DEFAULT"
  }

class CapacitorKeyboardProvider(
  private val config: CapacitorKeyboardConfig = CapacitorKeyboardConfig(),
) : KeyboardProvider {
  private var visible = false
  private var height = 0

  private fun requirePlugin(): CapacitorKeyboardPlugin =
    config.plugin
      ?: throw IllegalStateException("`@capacitor/keyboard` is required but not installed.")

  override suspend fun show() {
    requirePlugin().show()
    visible = true
  }

  override suspend fun hide() {
    requirePlugin().hide()
    visible = false
    height = 0
  }

  override suspend fun toggle() {
    if (visible) {
      hide()
    } else {
      show()
    }
  }

  override suspend fun getState(): KeyboardState =
    KeyboardState(
      isVisible = visible,
      height = height,
      screenHeight = config.screenHeightProvider(),
    )

  override suspend fun isVisible(): Boolean = visible

  override suspend fun setResizeMode(mode: KeyboardResizeMode) {
    requirePlugin().setResizeMode(mode.wire)
  }

  override suspend fun setStyle(style: KeyboardStyle) {
    requirePlugin().setStyle(toCapacitorKeyboardStyle(style))
  }

  override suspend fun setAccessoryBar(options: AccessoryBarOptions) {
    requirePlugin().setAccessoryBarVisible(options.visible)
  }

  override suspend fun setScroll(options: KeyboardScrollOptions) {
    requirePlugin().setScroll(isDisabled = !options.enabled)
  }

  override fun onShow(callback: (KeyboardShowEvent) -> Unit): () -> Unit {
    val plugin = config.plugin ?: return {}
    val handle =
      plugin.addWillShowListener { keyboardHeight ->
        visible = true
        height = keyboardHeight
        callback(KeyboardShowEvent(keyboardHeight = keyboardHeight))
      }
    return { handle.remove() }
  }

  override fun onHide(callback: (KeyboardHideEvent) -> Unit): () -> Unit {
    val plugin = config.plugin ?: return {}
    val handle =
      plugin.addWillHideListener {
        visible = false
        height = 0
        callback(KeyboardHideEvent())
      }
    return { handle.remove() }
  }

  override fun onHeightChange(callback: (Int) -> Unit): () -> Unit {
    val unsubShow = onShow { event -> callback(event.keyboardHeight) }
    val unsubHide = onHide { callback(0) }
    return {
      unsubShow()
      unsubHide()
    }
  }

  override suspend fun getCapabilities(): KeyboardCapabilities {
    val isNative = config.platform == NativePlatform.Ios || config.platform == NativePlatform.Android
    val isIos = config.platform == NativePlatform.Ios
    return KeyboardCapabilities(
      supported = isNative,
      canShowHide = isNative,
      canSetResizeMode = isIos,
      canSetStyle = isIos,
      canControlAccessoryBar = isIos,
      canControlScroll = isIos,
    )
  }
}

// ============================================================================
// 6. @molecule/app-keyboard-react-native
// ============================================================================

data class ReactNativeKeyboardEvent(
  val keyboardHeight: Int = 0,
  val duration: Int? = null,
)

interface ReactNativeKeyboardDriver {
  fun dismiss()

  fun screenHeight(): Int

  fun addListener(
    eventName: String,
    callback: (ReactNativeKeyboardEvent) -> Unit,
  ): () -> Unit
}

class ReactNativeKeyboardProvider(
  private val driver: ReactNativeKeyboardDriver,
) : KeyboardProvider {
  private var isKeyboardVisible = false
  private var keyboardHeight = 0

  override suspend fun show() {
    // React Native does not support programmatic keyboard show.
  }

  override suspend fun hide() {
    driver.dismiss()
  }

  override suspend fun toggle() {
    if (isKeyboardVisible) {
      hide()
    }
  }

  override suspend fun getState(): KeyboardState =
    KeyboardState(
      isVisible = isKeyboardVisible,
      height = keyboardHeight,
      screenHeight = driver.screenHeight() - keyboardHeight,
    )

  override suspend fun isVisible(): Boolean = isKeyboardVisible

  override suspend fun setResizeMode(mode: KeyboardResizeMode) {
    // Configured statically in AndroidManifest.xml / app.json in React Native.
  }

  override suspend fun setStyle(style: KeyboardStyle) {
    // Not configurable at runtime via React Native Keyboard API.
  }

  override suspend fun setAccessoryBar(options: AccessoryBarOptions) {
    // Not available in React Native Keyboard API.
  }

  override suspend fun setScroll(options: KeyboardScrollOptions) {
    // Managed by KeyboardAvoidingView / ScrollView in React Native.
  }

  override fun onShow(callback: (KeyboardShowEvent) -> Unit): () -> Unit =
    driver.addListener("keyboardDidShow") { event ->
      isKeyboardVisible = true
      keyboardHeight = event.keyboardHeight
      callback(
        KeyboardShowEvent(
          keyboardHeight = event.keyboardHeight,
          animationDuration = event.duration,
        ),
      )
    }

  override fun onHide(callback: (KeyboardHideEvent) -> Unit): () -> Unit =
    driver.addListener("keyboardDidHide") { event ->
      isKeyboardVisible = false
      keyboardHeight = 0
      callback(KeyboardHideEvent(animationDuration = event.duration))
    }

  override suspend fun getCapabilities(): KeyboardCapabilities =
    KeyboardCapabilities(
      supported = true,
      canShowHide = false,
      canSetResizeMode = false,
      canSetStyle = false,
      canControlAccessoryBar = false,
      canControlScroll = false,
    )
}

// ============================================================================
// 7. @molecule/app-lifecycle-capacitor
// ============================================================================

data class CapacitorRawNetworkStatus(
  val connected: Boolean,
  val connectionType: String,
)

interface CapacitorAppPlugin {
  suspend fun getLaunchUrl(): String?

  fun addAppStateChangeListener(listener: (Boolean) -> Unit): CapacitorListenerHandle

  fun addAppUrlOpenListener(listener: (String) -> Unit): CapacitorListenerHandle
}

interface CapacitorNetworkPlugin {
  suspend fun getStatus(): CapacitorRawNetworkStatus

  fun addNetworkStatusChangeListener(listener: (CapacitorRawNetworkStatus) -> Unit): CapacitorListenerHandle
}

fun interface CapacitorPageHideSource {
  fun addPageHideListener(listener: () -> Unit): () -> Unit
}

data class CapacitorLifecycleConfig(
  val app: CapacitorAppPlugin? = null,
  val network: CapacitorNetworkPlugin? = null,
  val pageHideSource: CapacitorPageHideSource? = null,
  val initialHidden: Boolean = false,
  val fallbackOnline: () -> Boolean = { true },
  val fallbackLocationHref: String? = null,
  val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
)

fun mapCapacitorNetworkStatus(raw: CapacitorRawNetworkStatus): NetworkStatus {
  val connectionType =
    when (raw.connectionType.lowercase()) {
      "wifi" -> ConnectionType.Wifi
      "cellular" -> ConnectionType.Cellular
      "ethernet" -> ConnectionType.Ethernet
      "none" -> ConnectionType.None
      else -> ConnectionType.Unknown
    }
  return NetworkStatus(
    connected = raw.connected,
    connectionType = connectionType,
    metered = connectionType == ConnectionType.Cellular,
  )
}

class CapacitorLifecycleProvider(
  private val config: CapacitorLifecycleConfig = CapacitorLifecycleConfig(),
) : LifecycleProvider {
  private val handles = mutableListOf<CapacitorListenerHandle>()
  private val domCleanups = mutableListOf<() -> Unit>()
  private var currentAppState: AppState = if (config.initialHidden) AppState.Background else AppState.Active
  private var lastNetwork: NetworkStatus? = null
  private var lastLaunchInfo: LaunchInfo? = null

  override val state: AppState
    get() = currentAppState

  override val network: NetworkStatus?
    get() = lastNetwork

  override val battery: BatteryStatus?
    get() = null

  override val launchInfo: LaunchInfo?
    get() = lastLaunchInfo

  suspend fun fetchNetworkStatus(): NetworkStatus {
    val plugin = config.network
    val status =
      if (plugin != null) {
        mapCapacitorNetworkStatus(plugin.getStatus())
      } else {
        val online = config.fallbackOnline()
        NetworkStatus(
          connected = online,
          connectionType = if (online) ConnectionType.Unknown else ConnectionType.None,
        )
      }
    lastNetwork = status
    return status
  }

  suspend fun fetchLaunchInfo(): LaunchInfo? {
    val app = config.app
    val info =
      if (app != null) {
        LaunchInfo(coldStart = true, url = app.getLaunchUrl())
      } else {
        config.fallbackLocationHref?.takeIf { it.isNotEmpty() }?.let { LaunchInfo(coldStart = true, url = it) }
      }
    lastLaunchInfo = info
    return info
  }

  override fun onAppStateChange(listener: (AppStateChange) -> Unit): () -> Unit {
    val app = config.app ?: return {}
    val handle =
      app.addAppStateChangeListener { isActive ->
        val previous = currentAppState
        val current = if (isActive) AppState.Active else AppState.Background
        currentAppState = current
        if (previous != current) {
          listener(AppStateChange(previous = previous, current = current, timestamp = config.clock()))
        }
      }
    handles.add(handle)
    return {
      handles.remove(handle)
      handle.remove()
    }
  }

  override fun onNetworkChange(listener: (NetworkStatus) -> Unit): () -> Unit {
    val networkPlugin = config.network ?: return {}
    val handle =
      networkPlugin.addNetworkStatusChangeListener { raw ->
        val mapped = mapCapacitorNetworkStatus(raw)
        lastNetwork = mapped
        listener(mapped)
      }
    handles.add(handle)
    return {
      handles.remove(handle)
      handle.remove()
    }
  }

  override fun onBatteryChange(listener: (BatteryStatus) -> Unit): () -> Unit = {}

  override fun onTerminate(listener: () -> Unit): () -> Unit {
    val source = config.pageHideSource ?: return {}
    val cleanup = source.addPageHideListener(listener)
    domCleanups.add(cleanup)
    return {
      domCleanups.remove(cleanup)
      cleanup()
    }
  }

  override fun onUrlOpen(listener: (String) -> Unit): () -> Unit {
    val app = config.app ?: return {}
    val handle = app.addAppUrlOpenListener { url -> listener(url) }
    handles.add(handle)
    return {
      handles.remove(handle)
      handle.remove()
    }
  }

  override fun onMemoryWarning(listener: () -> Unit): () -> Unit = {}

  override fun close() {
    val handlesSnapshot = handles.toList()
    handles.clear()
    handlesSnapshot.forEach { handle -> handle.remove() }
    val cleanupsSnapshot = domCleanups.toList()
    domCleanups.clear()
    cleanupsSnapshot.forEach { cleanup -> cleanup() }
  }
}

// ============================================================================
// 8. @molecule/app-lifecycle-react-native
// ============================================================================

interface ReactNativeLifecycleDriver {
  val currentAppState: String

  fun addAppStateListener(
    event: String,
    callback: (String?) -> Unit,
  ): () -> Unit

  fun addLinkingUrlListener(callback: (String) -> Unit): () -> Unit

  suspend fun getInitialUrl(): String?
}

data class ReactNativeLifecycleConfig(
  val trackUrlOpen: Boolean = true,
  val trackMemoryWarnings: Boolean = true,
  val connectivityCheckUrl: String = "https://clients3.google.com/generate_204",
  val connectivityCheckTimeoutMs: Long = 5000L,
  val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
)

fun mapReactNativeAppState(state: String): AppState =
  when (state) {
    "active" -> AppState.Active
    "inactive" -> AppState.Inactive
    "background" -> AppState.Background
    else -> AppState.Unknown
  }

class ReactNativeLifecycleProvider(
  private val driver: ReactNativeLifecycleDriver,
  private val connectivityProbe: ConnectivityProbe,
  private val config: ReactNativeLifecycleConfig = ReactNativeLifecycleConfig(),
) : LifecycleProvider {
  private var currentAppState: AppState = mapReactNativeAppState(driver.currentAppState)
  private var lastNetwork: NetworkStatus? = null
  private var lastLaunchInfo: LaunchInfo? = null

  private val appStateListeners = mutableListOf<(AppStateChange) -> Unit>()
  private val networkListeners = mutableListOf<(NetworkStatus) -> Unit>()
  private val batteryListeners = mutableListOf<(BatteryStatus) -> Unit>()
  private val terminateListeners = mutableListOf<() -> Unit>()
  private val urlListeners = mutableListOf<(String) -> Unit>()
  private val memoryListeners = mutableListOf<() -> Unit>()
  private val cleanups = mutableListOf<() -> Unit>()

  init {
    cleanups.add(
      driver.addAppStateListener("change") { nextRaw ->
        val previous = currentAppState
        currentAppState = mapReactNativeAppState(nextRaw ?: "unknown")
        val change =
          AppStateChange(
            previous = previous,
            current = currentAppState,
            timestamp = config.clock(),
          )
        appStateListeners.toList().forEach { listener -> listener(change) }
      },
    )

    if (config.trackMemoryWarnings) {
      cleanups.add(
        driver.addAppStateListener("memoryWarning") {
          memoryListeners.toList().forEach { listener -> listener() }
        },
      )
    }

    if (config.trackUrlOpen) {
      cleanups.add(
        driver.addLinkingUrlListener { url ->
          urlListeners.toList().forEach { listener -> listener(url) }
        },
      )
    }
  }

  override val state: AppState
    get() = currentAppState

  override val network: NetworkStatus?
    get() = lastNetwork

  override val battery: BatteryStatus?
    get() = null

  override val launchInfo: LaunchInfo?
    get() = lastLaunchInfo

  suspend fun probeNetworkStatus(): NetworkStatus {
    val status =
      try {
        val code = connectivityProbe.checkHead(config.connectivityCheckUrl, config.connectivityCheckTimeoutMs)
        NetworkStatus(
          connected = code in 200..299 || code == 204,
          connectionType = ConnectionType.Unknown,
        )
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        NetworkStatus(connected = false, connectionType = ConnectionType.Unknown)
      }
    lastNetwork = status
    return status
  }

  suspend fun fetchLaunchInfo(): LaunchInfo? {
    val info =
      try {
        LaunchInfo(coldStart = true, url = driver.getInitialUrl())
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        null
      }
    lastLaunchInfo = info
    return info
  }

  override fun onAppStateChange(listener: (AppStateChange) -> Unit): () -> Unit {
    appStateListeners.add(listener)
    return { appStateListeners.remove(listener) }
  }

  override fun onNetworkChange(listener: (NetworkStatus) -> Unit): () -> Unit {
    networkListeners.add(listener)
    return { networkListeners.remove(listener) }
  }

  override fun onBatteryChange(listener: (BatteryStatus) -> Unit): () -> Unit {
    batteryListeners.add(listener)
    return { batteryListeners.remove(listener) }
  }

  override fun onTerminate(listener: () -> Unit): () -> Unit {
    terminateListeners.add(listener)
    return { terminateListeners.remove(listener) }
  }

  override fun onUrlOpen(listener: (String) -> Unit): () -> Unit {
    urlListeners.add(listener)
    return { urlListeners.remove(listener) }
  }

  override fun onMemoryWarning(listener: () -> Unit): () -> Unit {
    memoryListeners.add(listener)
    return { memoryListeners.remove(listener) }
  }

  override fun close() {
    val snapshot = cleanups.toList()
    cleanups.clear()
    snapshot.forEach { cleanup -> cleanup() }
    appStateListeners.clear()
    networkListeners.clear()
    batteryListeners.clear()
    terminateListeners.clear()
    urlListeners.clear()
    memoryListeners.clear()
  }
}

// ============================================================================
// 9. @molecule/app-network-react-native
// ============================================================================

enum class BondCellularGeneration(
  val wire: String,
) {
  TwoG("2g"),
  ThreeG("3g"),
  FourG("4g"),
  FiveG("5g"),
  Unknown("unknown"),
}

data class ReactNativeNetInfoState(
  val isConnected: Boolean?,
  val type: String,
  val cellularGeneration: String? = null,
  val isConnectionExpensive: Boolean? = null,
)

data class ReactNativeNetworkSnapshot(
  val status: NetworkStatus,
  val cellularGeneration: BondCellularGeneration? = null,
)

data class BondNetworkChangeEvent(
  val previous: ReactNativeNetworkSnapshot,
  val current: ReactNativeNetworkSnapshot,
  val connectivityChanged: Boolean,
  val connectionTypeChanged: Boolean,
)

data class BondNetworkCapabilities(
  val supported: Boolean,
  val canDetectConnectionType: Boolean,
  val canDetectCellularGeneration: Boolean,
  val canEstimateSpeed: Boolean,
  val canDetectMetered: Boolean,
)

interface ReactNativeNetInfoDriver {
  suspend fun fetch(): ReactNativeNetInfoState

  fun addEventListener(listener: (ReactNativeNetInfoState) -> Unit): () -> Unit
}

data class ReactNativeNetworkConfig(
  val connectivityCheckUrl: String = "https://clients3.google.com/generate_204",
  val connectivityCheckTimeoutMs: Long = 5000L,
)

fun mapNetInfoConnectionType(type: String): ConnectionType =
  when (type) {
    "wifi" -> ConnectionType.Wifi
    "cellular" -> ConnectionType.Cellular
    "ethernet" -> ConnectionType.Ethernet
    "bluetooth" -> ConnectionType.Bluetooth
    "vpn" -> ConnectionType.Vpn
    "other" -> ConnectionType.Other
    "none" -> ConnectionType.None
    else -> ConnectionType.Unknown
  }

fun mapNetInfoCellularGeneration(gen: String?): BondCellularGeneration? {
  if (gen == null) return null
  return when (gen) {
    "2g" -> BondCellularGeneration.TwoG
    "3g" -> BondCellularGeneration.ThreeG
    "4g" -> BondCellularGeneration.FourG
    "5g" -> BondCellularGeneration.FiveG
    else -> BondCellularGeneration.Unknown
  }
}

fun toReactNativeNetworkSnapshot(raw: ReactNativeNetInfoState): ReactNativeNetworkSnapshot {
  val connectionType = mapNetInfoConnectionType(raw.type)
  val generation = if (raw.type == "cellular") mapNetInfoCellularGeneration(raw.cellularGeneration) else null
  return ReactNativeNetworkSnapshot(
    status =
      NetworkStatus(
        connected = raw.isConnected ?: false,
        connectionType = connectionType,
        metered = raw.isConnectionExpensive,
      ),
    cellularGeneration = generation,
  )
}

class ReactNativeNetworkProvider(
  private val driver: ReactNativeNetInfoDriver,
  private val connectivityProbe: ConnectivityProbe,
  private val config: ReactNativeNetworkConfig = ReactNativeNetworkConfig(),
) : NetworkProvider {
  private val statusFlow =
    MutableStateFlow(NetworkStatus(connected = false, connectionType = ConnectionType.Unknown))
  private var lastSnapshot: ReactNativeNetworkSnapshot? = null
  private val changeListeners = mutableListOf<(BondNetworkChangeEvent) -> Unit>()
  private val onlineListeners = mutableListOf<() -> Unit>()
  private val offlineListeners = mutableListOf<() -> Unit>()
  private var unsubscribeNetInfo: (() -> Unit)? = null

  override val status: NetworkStatus
    get() = statusFlow.value

  override val readings: Flow<NetworkStatus>
    get() = statusFlow

  private fun hasListeners(): Boolean = changeListeners.isNotEmpty() || onlineListeners.isNotEmpty() || offlineListeners.isNotEmpty()

  private fun ensureListening() {
    if (unsubscribeNetInfo != null || !hasListeners()) return
    unsubscribeNetInfo =
      driver.addEventListener { raw ->
        val current = toReactNativeNetworkSnapshot(raw)
        val previous = lastSnapshot ?: current
        lastSnapshot = current
        statusFlow.value = current.status

        val event =
          BondNetworkChangeEvent(
            previous = previous,
            current = current,
            connectivityChanged = previous.status.connected != current.status.connected,
            connectionTypeChanged = previous.status.connectionType != current.status.connectionType,
          )

        changeListeners.toList().forEach { listener -> listener(event) }

        if (current.status.connected && !previous.status.connected) {
          onlineListeners.toList().forEach { listener -> listener() }
        }
        if (!current.status.connected && previous.status.connected) {
          offlineListeners.toList().forEach { listener -> listener() }
        }
      }
  }

  private fun stopListeningIfIdle() {
    if (!hasListeners()) {
      val unsub = unsubscribeNetInfo
      unsubscribeNetInfo = null
      unsub?.invoke()
    }
  }

  suspend fun fetchStatus(): ReactNativeNetworkSnapshot {
    val snapshot = toReactNativeNetworkSnapshot(driver.fetch())
    lastSnapshot = snapshot
    statusFlow.value = snapshot.status
    return snapshot
  }

  suspend fun isConnectedNow(): Boolean = fetchStatus().status.connected

  suspend fun currentConnectionType(): ConnectionType = fetchStatus().status.connectionType

  fun subscribeChanges(callback: (BondNetworkChangeEvent) -> Unit): () -> Unit {
    changeListeners.add(callback)
    ensureListening()
    return {
      changeListeners.remove(callback)
      stopListeningIfIdle()
    }
  }

  fun subscribeOnline(callback: () -> Unit): () -> Unit {
    onlineListeners.add(callback)
    ensureListening()
    return {
      onlineListeners.remove(callback)
      stopListeningIfIdle()
    }
  }

  fun subscribeOffline(callback: () -> Unit): () -> Unit {
    offlineListeners.add(callback)
    ensureListening()
    return {
      offlineListeners.remove(callback)
      stopListeningIfIdle()
    }
  }

  suspend fun probeConnectivity(url: String? = null): Boolean {
    val target = url ?: config.connectivityCheckUrl
    return try {
      val code = connectivityProbe.checkHead(target, config.connectivityCheckTimeoutMs)
      code in 200..299 || code == 204
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      false
    }
  }

  fun queryCapabilities(): BondNetworkCapabilities =
    BondNetworkCapabilities(
      supported = true,
      canDetectConnectionType = true,
      canDetectCellularGeneration = true,
      canEstimateSpeed = false,
      canDetectMetered = true,
    )
}

// ============================================================================
// 10. @molecule/app-push-capacitor
// ============================================================================

data class CapacitorPushNotificationPayload(
  val id: String,
  val title: String? = null,
  val body: String? = null,
  val data: Map<String, Any?>? = null,
  val badge: Int? = null,
  val tag: String? = null,
  val group: String? = null,
)

data class CapacitorPushActionPayload(
  val actionId: String,
  val notification: CapacitorPushNotificationPayload,
)

data class CapacitorPushChannel(
  val id: String,
  val name: String,
  val description: String? = null,
  val importance: Int = 4,
)

interface CapacitorPushNotificationsPlugin {
  suspend fun checkPermissions(): String

  suspend fun requestPermissions(): String

  fun triggerRegister()

  suspend fun unregister() {}

  suspend fun getDeliveredNotifications(): List<CapacitorPushNotificationPayload>

  suspend fun removeDeliveredNotifications(notifications: List<CapacitorPushNotificationPayload>)

  suspend fun removeAllDeliveredNotifications()

  val supportsChannels: Boolean
    get() = true

  suspend fun createChannel(channel: CapacitorPushChannel) {}

  fun addRegistrationListener(listener: (String) -> Unit): CapacitorListenerHandle

  fun addRegistrationErrorListener(listener: (String) -> Unit): CapacitorListenerHandle

  fun addNotificationReceivedListener(listener: (CapacitorPushNotificationPayload) -> Unit): CapacitorListenerHandle

  fun addNotificationActionListener(listener: (CapacitorPushActionPayload) -> Unit): CapacitorListenerHandle
}

data class CapacitorLocalNotificationRequest(
  val id: Int,
  val title: String,
  val body: String,
  val extra: Map<String, Any?>? = null,
  val sound: String? = null,
  val channelId: String? = null,
  val atEpochMs: Long? = null,
  val every: String? = null,
)

interface CapacitorLocalNotificationsPlugin {
  suspend fun schedule(notifications: List<CapacitorLocalNotificationRequest>)

  suspend fun cancel(ids: List<Int>)

  suspend fun getPending(): List<CapacitorLocalNotificationRequest>
}

data class CapacitorPushConfig(
  val androidChannelId: String? = null,
  val androidChannelName: String? = null,
  val androidChannelDescription: String? = null,
  val registrationTimeoutMs: Long = 15_000L,
  val platform: PushPlatform = PushPlatform.Web,
  val pushNotifications: CapacitorPushNotificationsPlugin? = null,
  val localNotifications: CapacitorLocalNotificationsPlugin? = null,
  val badge: CapacitorBadgePlugin? = null,
  val webBadger: CapacitorWebBadger? = null,
  val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
)

private val digitsOnlyRegex = Regex("^\\d+$")

fun capacitorNumericNotificationId(id: String): Int {
  if (digitsOnlyRegex.matches(id)) {
    val parsed = id.toLongOrNull()
    if (parsed != null && parsed in 1L..Int.MAX_VALUE.toLong()) {
      return parsed.toInt()
    }
  }
  var hash = 2166136261u
  for (ch in id) {
    hash = hash xor ch.code.toUInt()
    hash *= 16777619u
  }
  val positive = (hash shr 1).toInt()
  return if (positive == 0) 1 else positive
}

fun mapCapacitorPushPermission(status: String): PushPermissionStatus =
  when (status) {
    "granted" -> PushPermissionStatus.Granted
    "denied" -> PushPermissionStatus.Denied
    "prompt", "prompt-with-rationale" -> PushPermissionStatus.Prompt
    else -> PushPermissionStatus.Default
  }

private fun mapCapacitorPushNotification(raw: CapacitorPushNotificationPayload): PushNotification =
  PushNotification(
    id = raw.id,
    title = raw.title ?: "",
    body = raw.body,
    data = raw.data,
    badge = raw.badge,
    tag = raw.tag ?: raw.group,
  )

class CapacitorPushProvider(
  private val config: CapacitorPushConfig = CapacitorPushConfig(),
) : PushProvider {
  private val handles = mutableListOf<CapacitorListenerHandle>()
  private var currentToken: PushToken? = null
  private var cachedBadgeCount = 0
  private var androidChannelEnsured = false
  private var nextLocalId = 1

  private fun requirePushPlugin(): CapacitorPushNotificationsPlugin =
    config.pushNotifications
      ?: throw IllegalStateException("`@capacitor/push-notifications` is required but not installed.")

  private fun requireLocalPlugin(): CapacitorLocalNotificationsPlugin =
    config.localNotifications
      ?: throw IllegalStateException("`@capacitor/local-notifications` is required but not installed.")

  private suspend fun ensureAndroidChannel(plugin: CapacitorPushNotificationsPlugin) {
    if (config.platform != PushPlatform.Android || androidChannelEnsured) return
    val channelId = config.androidChannelId?.takeIf { it.isNotEmpty() } ?: return
    if (!plugin.supportsChannels) return
    try {
      plugin.createChannel(
        CapacitorPushChannel(
          id = channelId,
          name = config.androidChannelName ?: channelId,
          description = config.androidChannelDescription,
          importance = 4,
        ),
      )
      androidChannelEnsured = true
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      // Channel creation failure must not block registration.
    }
  }

  override suspend fun checkPermission(): PushPermissionStatus = mapCapacitorPushPermission(requirePushPlugin().checkPermissions())

  override suspend fun requestPermission(): PushPermissionStatus = mapCapacitorPushPermission(requirePushPlugin().requestPermissions())

  override suspend fun register(options: PushRegisterOptions?): PushToken {
    val plugin = requirePushPlugin()
    ensureAndroidChannel(plugin)
    try {
      return withTimeout(config.registrationTimeoutMs) {
        suspendCancellableCoroutine<PushToken> { cont ->
          var settled = false
          var regHandle: CapacitorListenerHandle? = null
          var errHandle: CapacitorListenerHandle? = null

          fun cleanup() {
            regHandle?.remove()
            regHandle = null
            errHandle?.remove()
            errHandle = null
          }

          cont.invokeOnCancellation {
            settled = true
            cleanup()
          }

          regHandle =
            plugin.addRegistrationListener { tokenValue ->
              if (settled) return@addRegistrationListener
              settled = true
              cleanup()
              val token =
                PushToken(
                  value = tokenValue,
                  platform = config.platform,
                  timestamp = config.clock(),
                )
              currentToken = token
              cont.resume(token)
            }

          errHandle =
            plugin.addRegistrationErrorListener { errMsg ->
              if (settled) return@addRegistrationErrorListener
              settled = true
              cleanup()
              cont.resumeWithException(IllegalStateException("Push notification registration failed: $errMsg"))
            }

          try {
            plugin.triggerRegister()
          } catch (error: Exception) {
            if (!settled) {
              settled = true
              cleanup()
              cont.resumeWithException(error)
            }
          }
        }
      }
    } catch (_: TimeoutCancellationException) {
      throw IllegalStateException(
        "Push notification registration timed out after ${config.registrationTimeoutMs}ms.",
      )
    }
  }

  override suspend fun unregister() {
    requirePushPlugin().unregister()
    currentToken = null
  }

  override suspend fun getToken(): PushToken? = currentToken

  override fun onNotificationReceived(listener: (NotificationReceivedEvent) -> Unit): () -> Unit {
    val plugin = config.pushNotifications ?: return {}
    val handle =
      plugin.addNotificationReceivedListener { raw ->
        listener(
          NotificationReceivedEvent(
            notification = mapCapacitorPushNotification(raw),
            foreground = true,
          ),
        )
      }
    handles.add(handle)
    return {
      handles.remove(handle)
      handle.remove()
    }
  }

  override fun onNotificationAction(listener: (NotificationActionEvent) -> Unit): () -> Unit {
    val plugin = config.pushNotifications ?: return {}
    val handle =
      plugin.addNotificationActionListener { action ->
        listener(
          NotificationActionEvent(
            notification = mapCapacitorPushNotification(action.notification),
            actionId = action.actionId,
          ),
        )
      }
    handles.add(handle)
    return {
      handles.remove(handle)
      handle.remove()
    }
  }

  override fun onTokenChange(listener: (PushToken) -> Unit): () -> Unit {
    val plugin = config.pushNotifications ?: return {}
    val handle =
      plugin.addRegistrationListener { tokenValue ->
        val token = PushToken(value = tokenValue, platform = config.platform, timestamp = config.clock())
        currentToken = token
        listener(token)
      }
    handles.add(handle)
    return {
      handles.remove(handle)
      handle.remove()
    }
  }

  override suspend fun scheduleLocal(options: LocalNotificationOptions): String {
    val local = requireLocalPlugin()
    val rawId = options.id ?: (nextLocalId++).toString()
    val numericId = capacitorNumericNotificationId(rawId)
    local.schedule(
      listOf(
        CapacitorLocalNotificationRequest(
          id = numericId,
          title = options.title,
          body = options.body ?: "",
          extra = options.extra,
          sound = options.sound,
          channelId = options.channelId ?: config.androidChannelId,
          atEpochMs = options.atEpochMs,
          every = options.repeat?.wire,
        ),
      ),
    )
    return numericId.toString()
  }

  override suspend fun cancelLocal(id: String) {
    requireLocalPlugin().cancel(listOf(capacitorNumericNotificationId(id)))
  }

  override suspend fun cancelAllLocal() {
    val local = requireLocalPlugin()
    val pending = local.getPending()
    if (pending.isNotEmpty()) {
      local.cancel(pending.map { item -> item.id })
    }
  }

  override suspend fun getPendingLocal(): List<LocalNotificationOptions> =
    requireLocalPlugin().getPending().map { item ->
      LocalNotificationOptions(
        id = item.id.toString(),
        title = item.title,
        body = item.body.takeIf { it.isNotEmpty() },
        extra = item.extra,
      )
    }

  override suspend fun getDelivered(): List<PushNotification> =
    requirePushPlugin().getDeliveredNotifications().map { item -> mapCapacitorPushNotification(item) }

  override suspend fun removeDelivered(ids: List<String>) {
    val plugin = requirePushPlugin()
    val idSet = ids.toSet()
    val delivered = plugin.getDeliveredNotifications()
    val matching = delivered.filter { item -> item.id in idSet }
    if (matching.isNotEmpty()) {
      plugin.removeDeliveredNotifications(matching)
    }
  }

  override suspend fun removeAllDelivered() {
    requirePushPlugin().removeAllDeliveredNotifications()
  }

  override suspend fun setBadge(count: Int) {
    val normalized = count.coerceAtLeast(0)
    cachedBadgeCount = normalized
    val badgePlugin = config.badge
    if (badgePlugin != null) {
      badgePlugin.set(normalized)
      return
    }
    val webBadger = config.webBadger
    if (webBadger != null) {
      if (normalized == 0) {
        webBadger.clearAppBadge()
      } else {
        webBadger.setAppBadge(normalized)
      }
    }
  }

  override suspend fun getBadge(): Int {
    val badgePlugin = config.badge
    if (badgePlugin != null) {
      val value = badgePlugin.get()
      cachedBadgeCount = value
      return value
    }
    return cachedBadgeCount
  }

  override suspend fun clearBadge() {
    cachedBadgeCount = 0
    val badgePlugin = config.badge
    if (badgePlugin != null) {
      badgePlugin.clear()
      return
    }
    config.webBadger?.clearAppBadge()
  }

  override fun destroy() {
    val snapshot = handles.toList()
    handles.clear()
    snapshot.forEach { handle -> handle.remove() }
  }
}

// ============================================================================
// 11. @molecule/app-push-react-native
// ============================================================================

data class ExpoScheduledTrigger(
  val dateEpochMs: Long? = null,
  val channelId: String? = null,
)

data class ExpoScheduleRequest(
  val title: String,
  val body: String? = null,
  val data: Map<String, Any?>? = null,
  val sound: String? = null,
  val badge: Int? = null,
  val trigger: ExpoScheduledTrigger? = null,
)

data class ExpoNotificationData(
  val id: String,
  val title: String?,
  val body: String? = null,
  val data: Map<String, Any?>? = null,
  val badge: Int? = null,
  val sound: String? = null,
)

data class ExpoNotificationResponseData(
  val actionIdentifier: String,
  val notification: ExpoNotificationData,
)

data class ExpoForegroundPolicy(
  val shouldShowAlert: Boolean,
  val shouldPlaySound: Boolean,
  val shouldSetBadge: Boolean,
)

interface ReactNativePushDriver {
  val platform: PushPlatform
  val constantsProjectId: String?
    get() = null

  suspend fun getPermissions(): String

  suspend fun requestPermissions(): String

  suspend fun getExpoPushToken(projectId: String?): String

  suspend fun unregisterForNotifications()

  suspend fun setNotificationChannel(
    channelId: String,
    name: String,
  )

  fun setNotificationHandler(policy: ExpoForegroundPolicy)

  fun addNotificationReceivedListener(listener: (ExpoNotificationData) -> Unit): () -> Unit

  fun addNotificationResponseListener(listener: (ExpoNotificationResponseData) -> Unit): () -> Unit

  fun addDevicePushTokenListener(listener: (String) -> Unit): () -> Unit

  suspend fun scheduleNotification(request: ExpoScheduleRequest): String

  suspend fun cancelScheduledNotification(id: String)

  suspend fun cancelAllScheduledNotifications()

  suspend fun getAllScheduledNotifications(): List<ExpoNotificationData>

  suspend fun getPresentedNotifications(): List<ExpoNotificationData>

  suspend fun dismissNotification(id: String)

  suspend fun dismissAllNotifications()

  suspend fun setBadgeCount(count: Int)

  suspend fun getBadgeCount(): Int
}

data class ReactNativePushConfig(
  val androidChannelId: String? = null,
  val androidChannelName: String? = null,
  val projectId: String? = null,
  val handleForeground: Boolean = true,
  val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
)

fun mapExpoPushPermission(status: String): PushPermissionStatus =
  when (status) {
    "granted" -> PushPermissionStatus.Granted
    "denied" -> PushPermissionStatus.Denied
    else -> PushPermissionStatus.Default
  }

class ReactNativePushProvider(
  private val driver: ReactNativePushDriver,
  private val config: ReactNativePushConfig = ReactNativePushConfig(),
  private val scope: CoroutineScope? = null,
) : PushProvider {
  private val subscriptions = mutableListOf<() -> Unit>()
  private var currentToken: PushToken? = null
  private var currentDeviceToken: String? = null
  private var androidChannelEnsured = false

  val nativeDeviceToken: String?
    get() = currentDeviceToken

  private fun resolveProjectId(): String? =
    config.projectId?.takeIf { it.isNotEmpty() } ?: driver.constantsProjectId?.takeIf { it.isNotEmpty() }

  private suspend fun fetchExpoToken(): PushToken {
    val rawToken = driver.getExpoPushToken(resolveProjectId())
    val token =
      PushToken(
        value = rawToken,
        platform = driver.platform,
        timestamp = config.clock(),
      )
    currentToken = token
    return token
  }

  private suspend fun ensureAndroidChannel() {
    if (driver.platform != PushPlatform.Android || androidChannelEnsured) return
    val channelId = config.androidChannelId?.takeIf { it.isNotEmpty() } ?: return
    try {
      driver.setNotificationChannel(channelId, config.androidChannelName ?: channelId)
      androidChannelEnsured = true
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      // Never break registration or local scheduling if channel creation fails.
    }
  }

  override suspend fun checkPermission(): PushPermissionStatus = mapExpoPushPermission(driver.getPermissions())

  override suspend fun requestPermission(): PushPermissionStatus = mapExpoPushPermission(driver.requestPermissions())

  override suspend fun register(options: PushRegisterOptions?): PushToken {
    val token = fetchExpoToken()
    ensureAndroidChannel()
    return token
  }

  override suspend fun unregister() {
    driver.unregisterForNotifications()
    currentToken = null
    currentDeviceToken = null
  }

  override suspend fun getToken(): PushToken? = currentToken

  override fun onNotificationReceived(listener: (NotificationReceivedEvent) -> Unit): () -> Unit {
    if (config.handleForeground) {
      driver.setNotificationHandler(
        ExpoForegroundPolicy(
          shouldShowAlert = true,
          shouldPlaySound = true,
          shouldSetBadge = true,
        ),
      )
    }
    val unsub =
      driver.addNotificationReceivedListener { item ->
        listener(
          NotificationReceivedEvent(
            notification =
              PushNotification(
                id = item.id,
                title = item.title ?: "",
                body = item.body,
                data = item.data,
                badge = item.badge,
                sound = item.sound,
              ),
            foreground = true,
          ),
        )
      }
    subscriptions.add(unsub)
    return {
      subscriptions.remove(unsub)
      unsub()
    }
  }

  override fun onNotificationAction(listener: (NotificationActionEvent) -> Unit): () -> Unit {
    val unsub =
      driver.addNotificationResponseListener { response ->
        listener(
          NotificationActionEvent(
            notification =
              PushNotification(
                id = response.notification.id,
                title = response.notification.title ?: "",
                body = response.notification.body,
                data = response.notification.data,
              ),
            actionId = response.actionIdentifier,
          ),
        )
      }
    subscriptions.add(unsub)
    return {
      subscriptions.remove(unsub)
      unsub()
    }
  }

  override fun onTokenChange(listener: (PushToken) -> Unit): () -> Unit {
    val unsub =
      driver.addDevicePushTokenListener { rawDeviceToken ->
        currentDeviceToken = rawDeviceToken
        scope?.launch {
          try {
            val refreshed = fetchExpoToken()
            listener(refreshed)
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (_: Exception) {
            // Keep existing Expo token intact if refresh fails.
          }
        }
      }
    subscriptions.add(unsub)
    return {
      subscriptions.remove(unsub)
      unsub()
    }
  }

  override suspend fun scheduleLocal(options: LocalNotificationOptions): String {
    ensureAndroidChannel()
    val channelId =
      if (driver.platform == PushPlatform.Android) {
        options.channelId ?: config.androidChannelId
      } else {
        null
      }
    val trigger =
      when {
        options.atEpochMs != null -> ExpoScheduledTrigger(dateEpochMs = options.atEpochMs, channelId = channelId)
        channelId != null -> ExpoScheduledTrigger(dateEpochMs = null, channelId = channelId)
        else -> null
      }
    return driver.scheduleNotification(
      ExpoScheduleRequest(
        title = options.title,
        body = options.body,
        data = options.extra,
        sound = options.sound?.takeIf { it.isNotEmpty() },
        badge = options.badge,
        trigger = trigger,
      ),
    )
  }

  override suspend fun cancelLocal(id: String) {
    driver.cancelScheduledNotification(id)
  }

  override suspend fun cancelAllLocal() {
    driver.cancelAllScheduledNotifications()
  }

  override suspend fun getPendingLocal(): List<LocalNotificationOptions> =
    driver.getAllScheduledNotifications().map { item ->
      LocalNotificationOptions(
        id = item.id,
        title = item.title ?: "",
        body = item.body,
        extra = item.data,
      )
    }

  override suspend fun getDelivered(): List<PushNotification> =
    driver.getPresentedNotifications().map { item ->
      PushNotification(
        id = item.id,
        title = item.title ?: "",
        body = item.body,
        data = item.data,
      )
    }

  override suspend fun removeDelivered(ids: List<String>) {
    for (id in ids) {
      driver.dismissNotification(id)
    }
  }

  override suspend fun removeAllDelivered() {
    driver.dismissAllNotifications()
  }

  override suspend fun setBadge(count: Int) {
    driver.setBadgeCount(count)
  }

  override suspend fun getBadge(): Int = driver.getBadgeCount()

  override suspend fun clearBadge() {
    driver.setBadgeCount(0)
  }

  override fun destroy() {
    val snapshot = subscriptions.toList()
    subscriptions.clear()
    snapshot.forEach { unsub -> unsub() }
  }
}

// ============================================================================
// 12. @molecule/app-share-capacitor
// ============================================================================

class ShareAbortException(
  val errorName: String,
  message: String,
) : Exception(message)

data class CapacitorSharePayload(
  val title: String? = null,
  val text: String? = null,
  val url: String? = null,
  val files: List<String>? = null,
  val dialogTitle: String? = null,
)

interface CapacitorSharePlugin {
  suspend fun canShare(): Boolean

  suspend fun share(payload: CapacitorSharePayload): String?
}

interface WebShareDriver {
  suspend fun share(
    title: String?,
    text: String?,
    url: String?,
  )
}

data class CapacitorShareConfig(
  val plugin: CapacitorSharePlugin? = null,
  val webShare: WebShareDriver? = null,
)

private val cancelErrorRegex = Regex("cancel", RegexOption.IGNORE_CASE)

fun isShareCancelError(error: Throwable): Boolean {
  if (error is ShareAbortException && error.errorName == "AbortError") return true
  if (error::class.simpleName == "AbortError") return true
  val message = error.message
  return message != null && cancelErrorRegex.containsMatchIn(message)
}

class CapacitorShareProvider(
  private val config: CapacitorShareConfig = CapacitorShareConfig(),
) : ShareProvider {
  private var lastSupported: Boolean = config.plugin != null || config.webShare != null

  override val capabilities: ShareCapabilities
    get() =
      if (config.plugin != null) {
        ShareCapabilities(
          supported = lastSupported,
          fileSharing = lastSupported,
          multipleFiles = lastSupported,
        )
      } else {
        ShareCapabilities(
          supported = lastSupported,
          fileSharing = false,
          multipleFiles = false,
        )
      }

  override fun canShareContent(options: ShareOptions): Boolean {
    if (!capabilities.supported) return false
    return !options.title.isNullOrEmpty() ||
      !options.text.isNullOrEmpty() ||
      !options.url.isNullOrEmpty() ||
      options.files.isNotEmpty()
  }

  suspend fun checkCanShare(): Boolean {
    val plugin = config.plugin
    val supported = if (plugin != null) plugin.canShare() else config.webShare != null
    lastSupported = supported
    return supported
  }

  suspend fun checkCapabilities(): ShareCapabilities {
    val supported = checkCanShare()
    return if (config.plugin != null) {
      ShareCapabilities(
        supported = supported,
        fileSharing = supported,
        multipleFiles = supported,
      )
    } else {
      ShareCapabilities(
        supported = supported,
        fileSharing = false,
        multipleFiles = false,
      )
    }
  }

  suspend fun sharePaths(
    filePaths: List<String>,
    title: String? = null,
    text: String? = null,
    url: String? = null,
    dialogTitle: String? = null,
  ): ShareResult {
    val plugin = config.plugin
    if (plugin != null) {
      return try {
        val activity =
          plugin.share(
            CapacitorSharePayload(
              title = title,
              text = text,
              url = url,
              files = filePaths.takeIf { it.isNotEmpty() },
              dialogTitle = dialogTitle,
            ),
          )
        ShareResult(completed = true, activityType = activity)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Exception) {
        if (isShareCancelError(error)) {
          ShareResult(completed = false)
        } else {
          ShareResult(completed = false, error = error.message ?: error.toString())
        }
      }
    }
    val webShare = config.webShare
    if (webShare != null) {
      return try {
        webShare.share(title = title, text = text, url = url)
        ShareResult(completed = true)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Exception) {
        if (isShareCancelError(error)) {
          ShareResult(completed = false)
        } else {
          ShareResult(completed = false, error = error.message ?: error.toString())
        }
      }
    }
    return ShareResult(completed = false, error = "Share API is not supported on this platform.")
  }

  override suspend fun share(options: ShareOptions): ShareResult =
    sharePaths(
      filePaths = options.files.map { file -> file.name },
      title = options.title,
      text = options.text,
      url = options.url,
      dialogTitle = options.dialogTitle,
    )
}

// ============================================================================
// 13. @molecule/app-splash-screen-capacitor
// ============================================================================

interface CapacitorSplashScreenPlugin {
  suspend fun show(options: SplashScreenShowOptions)

  suspend fun hide(options: SplashScreenHideOptions?)
}

data class CapacitorSplashScreenConfig(
  val defaultFadeOutDuration: Long? = null,
  val plugin: CapacitorSplashScreenPlugin? = null,
)

class CapacitorSplashScreenProvider(
  private val bondConfig: CapacitorSplashScreenConfig = CapacitorSplashScreenConfig(),
) : SplashScreenProvider {
  private var visible = false
  private var animating = false
  private var defaultFadeOutDuration: Long? = bondConfig.defaultFadeOutDuration
  private var defaultFadeInDuration: Long? = null
  private var defaultShowDuration: Long? = null
  private var defaultAutoHide: Boolean? = null

  private fun requirePlugin(): CapacitorSplashScreenPlugin =
    bondConfig.plugin
      ?: throw IllegalStateException("`@capacitor/splash-screen` is required but not installed.")

  override suspend fun show(options: SplashScreenShowOptions?) {
    val plugin = requirePlugin()
    animating = true
    try {
      plugin.show(
        SplashScreenShowOptions(
          autoHide = options?.autoHide ?: defaultAutoHide,
          showDuration = options?.showDuration ?: defaultShowDuration,
          fadeInDuration = options?.fadeInDuration ?: defaultFadeInDuration,
          fadeOutDuration = options?.fadeOutDuration ?: defaultFadeOutDuration,
        ),
      )
      visible = true
    } finally {
      animating = false
    }
  }

  override suspend fun hide(options: SplashScreenHideOptions?) {
    val plugin = requirePlugin()
    animating = true
    try {
      val fadeOut = options?.fadeOutDuration ?: defaultFadeOutDuration
      plugin.hide(fadeOut?.let { SplashScreenHideOptions(fadeOutDuration = it) })
      visible = false
    } finally {
      animating = false
    }
  }

  override suspend fun getState(): SplashScreenState = SplashScreenState(visible = visible, animating = animating)

  override suspend fun isVisible(): Boolean = visible

  override suspend fun configure(config: SplashScreenConfig) {
    config.fadeOutDuration?.let { defaultFadeOutDuration = it }
    config.fadeInDuration?.let { defaultFadeInDuration = it }
    config.showDuration?.let { defaultShowDuration = it }
    config.autoHide?.let { defaultAutoHide = it }
  }

  override suspend fun getCapabilities(): SplashScreenCapabilities =
    SplashScreenCapabilities(
      supported = true,
      spinnerSupported = true,
      configurable = true,
      dynamicBackground = false,
    )
}

// ============================================================================
// 14. @molecule/app-splash-screen-react-native
// ============================================================================

interface ReactNativeSplashScreenDriver {
  fun onPreventAutoHideInit() {}

  suspend fun preventAutoHideAsync(): Boolean

  suspend fun hideAsync(): Boolean
}

data class ReactNativeSplashScreenConfig(
  val preventAutoHide: Boolean = true,
)

class ReactNativeSplashScreenProvider(
  private val driver: ReactNativeSplashScreenDriver,
  config: ReactNativeSplashScreenConfig = ReactNativeSplashScreenConfig(),
  scope: CoroutineScope? = null,
) : SplashScreenProvider {
  private var visible = true
  private var animating = false

  init {
    if (config.preventAutoHide) {
      driver.onPreventAutoHideInit()
      scope?.launch {
        try {
          driver.preventAutoHideAsync()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          // Best-effort preventAutoHide on initialization.
        }
      }
    }
  }

  override suspend fun show(options: SplashScreenShowOptions?) {
    driver.preventAutoHideAsync()
    visible = true
  }

  override suspend fun hide(options: SplashScreenHideOptions?) {
    animating = true
    try {
      driver.hideAsync()
      visible = false
    } finally {
      animating = false
    }
  }

  override suspend fun getState(): SplashScreenState = SplashScreenState(visible = visible, animating = animating)

  override suspend fun isVisible(): Boolean = visible

  override suspend fun getCapabilities(): SplashScreenCapabilities =
    SplashScreenCapabilities(
      supported = true,
      spinnerSupported = false,
      configurable = false,
      dynamicBackground = false,
    )
}

// ============================================================================
// 15. @molecule/app-status-bar-capacitor
// ============================================================================

data class CapacitorStatusBarInfo(
  val visible: Boolean,
  val style: String,
  val color: String? = null,
  val overlays: Boolean? = null,
)

interface CapacitorStatusBarPlugin {
  suspend fun setStyle(style: String)

  suspend fun setBackgroundColor(color: String)

  suspend fun show(animation: String)

  suspend fun hide(animation: String)

  suspend fun setOverlaysWebView(overlay: Boolean)

  suspend fun getInfo(): CapacitorStatusBarInfo
}

data class CapacitorStatusBarConfig(
  val initialStyle: StatusBarStyle = StatusBarStyle.Default,
  val initialBackgroundColor: String = "#000000",
  val platform: NativePlatform = NativePlatform.Web,
  val plugin: CapacitorStatusBarPlugin? = null,
)

fun toCapacitorStatusBarStyle(style: StatusBarStyle): String =
  when (style) {
    StatusBarStyle.Dark -> "LIGHT"
    StatusBarStyle.Light -> "DARK"
    StatusBarStyle.Default -> "DEFAULT"
  }

fun fromCapacitorStatusBarStyle(style: String): StatusBarStyle =
  when (style.uppercase()) {
    "LIGHT" -> StatusBarStyle.Dark
    "DARK" -> StatusBarStyle.Light
    else -> StatusBarStyle.Default
  }

fun toCapacitorStatusBarAnimation(animation: StatusBarAnimation?): String =
  when (animation) {
    StatusBarAnimation.Fade -> "FADE"
    StatusBarAnimation.Slide -> "SLIDE"
    StatusBarAnimation.None, null -> "NONE"
  }

class CapacitorStatusBarProvider(
  private val bondConfig: CapacitorStatusBarConfig = CapacitorStatusBarConfig(),
) : StatusBarProvider {
  private var currentStyle: StatusBarStyle = bondConfig.initialStyle
  private var currentBackgroundColor: String = bondConfig.initialBackgroundColor
  private var currentVisible = true
  private var currentOverlaysWebView = false

  private fun requirePlugin(): CapacitorStatusBarPlugin =
    bondConfig.plugin
      ?: throw IllegalStateException("`@capacitor/status-bar` is required but not installed.")

  override suspend fun setBackgroundColor(color: String) {
    requirePlugin().setBackgroundColor(color)
    currentBackgroundColor = color
  }

  override suspend fun setStyle(style: StatusBarStyle) {
    requirePlugin().setStyle(toCapacitorStatusBarStyle(style))
    currentStyle = style
  }

  override suspend fun show(animation: StatusBarAnimation?) {
    requirePlugin().show(toCapacitorStatusBarAnimation(animation))
    currentVisible = true
  }

  override suspend fun hide(animation: StatusBarAnimation?) {
    requirePlugin().hide(toCapacitorStatusBarAnimation(animation))
    currentVisible = false
  }

  override suspend fun setOverlaysWebView(overlay: Boolean) {
    requirePlugin().setOverlaysWebView(overlay)
    currentOverlaysWebView = overlay
  }

  override suspend fun getState(): StatusBarState {
    val info = requirePlugin().getInfo()
    currentVisible = info.visible
    currentStyle = fromCapacitorStatusBarStyle(info.style)
    if (!info.color.isNullOrEmpty()) {
      currentBackgroundColor = info.color
    }
    if (info.overlays != null) {
      currentOverlaysWebView = info.overlays
    }
    return StatusBarState(
      visible = currentVisible,
      backgroundColor = currentBackgroundColor,
      style = currentStyle,
      overlaysWebView = currentOverlaysWebView,
      height = 0,
    )
  }

  override suspend fun getHeight(): Int = 0

  override suspend fun configure(config: StatusBarConfig) {
    config.backgroundColor?.let { setBackgroundColor(it) }
    config.style?.let { setStyle(it) }
    config.visible?.let { visible ->
      if (visible) show() else hide()
    }
    config.overlaysWebView?.let { setOverlaysWebView(it) }
  }

  override suspend fun getCapabilities(): StatusBarCapabilities {
    val isNative = bondConfig.platform == NativePlatform.Ios || bondConfig.platform == NativePlatform.Android
    return StatusBarCapabilities(
      supported = isNative,
      canSetBackgroundColor = bondConfig.platform == NativePlatform.Android,
      canSetStyle = isNative,
      canSetVisibility = isNative,
      canSetOverlay = isNative,
      supportsAnimation = bondConfig.platform == NativePlatform.Ios,
    )
  }
}

// ============================================================================
// 16. @molecule/app-status-bar-react-native
// ============================================================================

interface ReactNativeStatusBarDriver {
  val platform: NativePlatform
  val currentHeight: Int?

  fun setBackgroundColor(
    color: String,
    animated: Boolean,
  )

  fun setBarStyle(
    style: String,
    animated: Boolean,
  )

  fun setHidden(
    hidden: Boolean,
    animation: String,
  )

  fun setTranslucent(translucent: Boolean)
}

data class ReactNativeStatusBarConfig(
  val initialBackgroundColor: String? = null,
  val initialStyle: StatusBarStyle? = null,
  val animated: Boolean = true,
)

fun toReactNativeBarStyle(style: StatusBarStyle): String =
  when (style) {
    StatusBarStyle.Dark -> "dark-content"
    StatusBarStyle.Light -> "light-content"
    StatusBarStyle.Default -> "default"
  }

fun toReactNativeStatusBarAnimation(animation: StatusBarAnimation?): String =
  when (animation) {
    StatusBarAnimation.Fade -> "fade"
    StatusBarAnimation.Slide -> "slide"
    StatusBarAnimation.None, null -> "none"
  }

class ReactNativeStatusBarProvider(
  private val driver: ReactNativeStatusBarDriver,
  private val bondConfig: ReactNativeStatusBarConfig = ReactNativeStatusBarConfig(),
) : StatusBarProvider {
  private var currentStyle: StatusBarStyle = bondConfig.initialStyle ?: StatusBarStyle.Default
  private var currentBackgroundColor: String = bondConfig.initialBackgroundColor ?: "#000000"
  private var currentVisible = true
  private var currentOverlaysWebView = false

  init {
    bondConfig.initialStyle?.let { initial ->
      driver.setBarStyle(toReactNativeBarStyle(initial), bondConfig.animated)
    }
    bondConfig.initialBackgroundColor?.let { initialColor ->
      if (driver.platform == NativePlatform.Android) {
        driver.setBackgroundColor(initialColor, bondConfig.animated)
      }
    }
  }

  override suspend fun setBackgroundColor(color: String) {
    driver.setBackgroundColor(color, bondConfig.animated)
    currentBackgroundColor = color
  }

  override suspend fun setStyle(style: StatusBarStyle) {
    driver.setBarStyle(toReactNativeBarStyle(style), bondConfig.animated)
    currentStyle = style
  }

  override suspend fun show(animation: StatusBarAnimation?) {
    driver.setHidden(false, toReactNativeStatusBarAnimation(animation))
    currentVisible = true
  }

  override suspend fun hide(animation: StatusBarAnimation?) {
    driver.setHidden(true, toReactNativeStatusBarAnimation(animation))
    currentVisible = false
  }

  override suspend fun setOverlaysWebView(overlay: Boolean) {
    driver.setTranslucent(overlay)
    currentOverlaysWebView = overlay
  }

  override suspend fun getState(): StatusBarState =
    StatusBarState(
      visible = currentVisible,
      backgroundColor = currentBackgroundColor,
      style = currentStyle,
      overlaysWebView = currentOverlaysWebView,
      height = driver.currentHeight ?: 0,
    )

  override suspend fun getHeight(): Int = driver.currentHeight ?: 0

  override suspend fun configure(config: StatusBarConfig) {
    config.backgroundColor?.let { setBackgroundColor(it) }
    config.style?.let { setStyle(it) }
    config.visible?.let { visible ->
      if (visible) show() else hide()
    }
    config.overlaysWebView?.let { setOverlaysWebView(it) }
  }

  override suspend fun getCapabilities(): StatusBarCapabilities {
    val isAndroid = driver.platform == NativePlatform.Android
    return StatusBarCapabilities(
      supported = true,
      canSetBackgroundColor = isAndroid,
      canSetStyle = true,
      canSetVisibility = true,
      canSetOverlay = isAndroid,
      supportsAnimation = true,
    )
  }
}
